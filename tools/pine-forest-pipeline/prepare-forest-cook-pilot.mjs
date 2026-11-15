/** Select a few real primitives from the assembled library for product checks.
 * No synthetic proxy replaces these vertices and no complete tree is Cooked.
 */
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const [inputArg, outputArg] = process.argv.slice(2);
assert(inputArg && outputArg);
const input = resolve(inputArg), output = resolve(outputArg);
const document = JSON.parse(await readFile(input, "utf8"));
await mkdir(output);
for (const descriptor of [...document.buffers, ...document.images]) {
  descriptor.uri = relative(output, resolve(dirname(input), decodeURIComponent(descriptor.uri)))
    .replaceAll("\\", "/").split("/").map(encodeURIComponent).join("/");
}
const names = ['fir_twig', 'tree_roots_01', 'pine_bark'];
const oldMaterials = document.materials;
const materials = [], meshes = [], nodes = [], selected = [];
for (const name of names) {
  const index = oldMaterials.findIndex(m => m.name === name);
  const candidates = document.meshes.flatMap(m => m.primitives).filter(p => p.material === index);
  const primitive = candidates.sort((a, b) => document.accessors[a.indices].count - document.accessors[b.indices].count)[0];
  assert(primitive, name);
  const triangles = document.accessors[primitive.indices].count / 3;
  assert(triangles > 0 && triangles < 100000);
  const material = materials.push(oldMaterials[index]) - 1;
  const mesh = meshes.push({ name, primitives: [{ ...primitive, material }] }) - 1;
  nodes.push({ name, mesh, translation: [nodes.length * 3, 0, 0] });
  selected.push({ name, triangles, material, mesh });
}
Object.assign(document, { materials, meshes, nodes, scenes: [{ name: "Pine real material product pilot", nodes: nodes.map((_, i) => i) }],
  extensionsUsed: [], extensionsRequired: [] });
await writeFile(join(output, "pilot.gltf"), JSON.stringify(document), { flag: "wx" });
await writeFile(join(output, "selection.json"), JSON.stringify({ selected, fullForestCook: false }, null, 2));
console.log(selected);
