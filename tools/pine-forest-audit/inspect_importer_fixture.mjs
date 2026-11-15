/** Synthetic Catalog diagnostics only: no geometry Cook, no forest export. */
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { NATIVE_COOKER_PATH } from '../../engine/tools/native-compiler.mjs';
import { OfflinePlacementStore } from '../../engine/tools/offline-placement-store.mjs';
import assert from 'node:assert/strict';
const root = resolve(process.argv[2] ?? 'D:/data/opensourceModel/forest/audit-2026-11-14-independent/importer-fixture-spool');
await mkdir(root, { recursive: true });
const binary = NATIVE_COOKER_PATH;
const receipt = JSON.parse(await readFile(join(dirname(binary), 'source.json'), 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(sha(await readFile(binary)), receipt.binarySha256, 'binary receipt identity');
for (const file of ['src/import/GltfImporter.cpp', 'cli/main.cpp', 'include/eengine_asset/GeometryCooker.h']) {
  assert.equal(sha(await readFile(resolve('engine/tools/asset-core', file))),
    receipt.inputs[`asset-core/${file}`], `current source identity: ${file}`);
}
const cases = [];
for (const [name, count, custom] of [['small', 3, false], ['custom', 3, true], ['capacity', 524289, false]]) {
  const bytes = Buffer.alloc(36 + count * 12);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => bytes.writeFloatLE(v, i * 4));
  for (let i = 0; i < count; i++) bytes.writeFloatLE(i, 36 + i * 12);
  const uri = `${name}.bin`;
  await writeFile(resolve(root, uri), bytes);
  const attributes = { TRANSLATION: 1, ...(custom ? { _ID: 1 } : {}) };
  const document = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    extensionsUsed: ['EXT_mesh_gpu_instancing'],
    nodes: [{ translation: [10, 20, 30], scale: [2, 2, 2], mesh: 0,
      extensions: { EXT_mesh_gpu_instancing: { attributes } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4, material: 0 }] }],
    materials: [{ alphaMode: 'MASK', alphaCutoff: 0.5, doubleSided: true }],
    buffers: [{ uri, byteLength: bytes.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: count * 12 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count, type: 'VEC3' }] };
  const path = resolve(root, `${name}.gltf`);
  await writeFile(path, JSON.stringify(document));
  const start = performance.now();
  const result = await new Promise((accept, reject) => {
    const child = spawn(binary, ['catalog', path, resolve(root, name + '-placements.bin')], { windowsHide: true, timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', outputBytes = 0;
    child.stdout.on('data', bytes => {
      outputBytes += bytes.length;
      if (outputBytes > 4 * 1024 ** 2) { child.kill(); reject(new Error('diagnostic output budget exceeded')); }
      else stdout += bytes;
    });
    child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-65536); });
    child.on('error', reject);
    child.on('close', (code, signal) => accept({ code, signal, stdout, stderr, outputBytes }));
  });
  await writeFile(resolve(root, `${name}.stdout.log`), result.stdout);
  await writeFile(resolve(root, `${name}.stderr.log`), result.stderr);
  if (name !== 'custom') {
    assert.equal(result.code, 0, result.stderr);
    const catalog = JSON.parse(result.stdout);
    assert.equal(catalog.tasks.length, 1);
    assert.equal(catalog.tasks[0].triangles, 1);
    assert.equal(catalog.tasks[0].material, 0);
    const placements = new OfflinePlacementStore(resolve(root, name + '-placements.bin'), catalog.placements, () => {});
    assert.equal(placements.length, count);
    let i = 0;
    for await (const placement of placements) {
      assert.deepEqual(placement.transform.slice(12, 15), [10 + 2 * i, 20, 30]);
      assert.equal(placement.ordinal, i++);
    }
    assert.equal(i, count);
  } else {
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Unsupported instance custom attribute/);
  }
  cases.push({ name, count, expected: name === 'custom' ? 'reject' : 'accept',
    exit_code: result.code, signal: result.signal, wall_seconds: (performance.now() - start) / 1000,
    input_bytes: bytes.length + (await stat(path)).size, stdout_bytes: result.outputBytes,
    stderr: result.stderr.trim(), status: 'passed expected diagnostic',
    gltf_sha256: sha(await readFile(path)), buffer_sha256: sha(bytes) });
}
const result = { schema: 'pine-importer-fixture-spool-v2', status: 'passed', binary,
  binary_sha256: receipt.binarySha256, verified_source: ['GltfImporter.cpp', 'cli/main.cpp', 'GeometryCooker.h'],
  scope: 'Synthetic external-buffer glTF Catalog only; no geometry/texture Cook or forest export', cases };
await writeFile(resolve(root, 'result.json'), JSON.stringify(result, null, 2) + '\n');
await writeFile(resolve('tools/pine-forest-audit/results-2026-11-14/importer-fixture-spool.json'), JSON.stringify(result, null, 2) + '\n');
console.log(result);
