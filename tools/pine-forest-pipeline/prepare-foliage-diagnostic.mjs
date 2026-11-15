/** Read-only bounded extraction from the frozen source. No forest export/Cook. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';

const source = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
await mkdir(output);
const full = JSON.parse(await readFile(source, 'utf8'));
const buffers = await Promise.all(full.buffers.map(b => readFile(resolve(dirname(source), decodeURIComponent(b.uri)))));
const binary = [], bufferViews = [], accessors = [], meshes = [], metadata = [];
let offset = 0;
function accessor(index) {
  const a = full.accessors[index];
  assert(a && !a.sparse);
  const v = full.bufferViews[a.bufferView];
  const padding = (4 - offset % 4) % 4;
  binary.push(Buffer.alloc(padding)); offset += padding;
  const bytes = buffers[v.buffer].subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
  const view = bufferViews.push({ ...v, buffer: 0, byteOffset: offset }) - 1;
  binary.push(bytes); offset += bytes.length;
  return accessors.push({ ...a, bufferView: view }) - 1;
}
for (const name of ['pine_twig', 'fir_twig', 'moss_01', 'fern_02']) {
  const material = full.materials.findIndex(m => m.name === name);
  const candidates = full.meshes.flatMap(m => m.primitives).filter(p => p.material === material);
  const primitive = candidates.sort((a,b) => full.accessors[a.indices].count - full.accessors[b.indices].count)[0];
  assert(primitive);
  meshes.push({ name, primitives: [{ attributes: Object.fromEntries(Object.entries(primitive.attributes)
    .map(([key,index]) => [key, accessor(index)])), indices: accessor(primitive.indices) }] });
  const bounds = full.accessors[primitive.attributes.POSITION];
  metadata.push({ name, material, triangles: full.accessors[primitive.indices].count / 3, min: bounds.min, max: bounds.max });
}
await writeFile(join(output,'geometry.bin'), Buffer.concat(binary));
await writeFile(join(output,'geometry.gltf'), JSON.stringify({ asset:{version:'2.0'}, buffers:[{uri:'geometry.bin',byteLength:offset}],
  bufferViews, accessors, meshes, nodes:meshes.map((_,mesh)=>({mesh})), scenes:[{nodes:meshes.map((_,i)=>i)}],scene:0 }));
await writeFile(join(output,'selection.json'), JSON.stringify({source, metadata},null,2));
console.log(metadata);
