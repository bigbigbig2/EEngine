import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFile } from '../../../engine/tools/asset-compiler-store.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const pipeline = resolve(process.env.PINE_FOREST_PIPELINE_DIR ?? 'D:/data/opensourceModel/forest/pipeline-2026-11-14');
const source = join(pipeline, 'forest-cook-source-v2');
const manifest = JSON.parse(await readFile(join(source, 'cook-input.json'), 'utf8'));
for (const file of manifest.files) {
  if (await hashFile(join(source, file.path)) !== file.sha256) throw new Error(`Frozen input changed: ${file.path}`);
}
const output = resolve(process.env.PINE_FOREST_COOK_DIR ?? join(pipeline, 'forest-full-cook-v1'));
await new Promise((accept, reject) => {
  const child = spawn(process.execPath, ['engine/tools/cook-offline-scene.mjs', join(source, 'forest.gltf'),
    output, '1', '--vt', '--fixed', '--memory-mib', '16384', '--geometry-concurrency', '1'],
    { cwd: repo, stdio: 'inherit', windowsHide: true });
  child.once('error', reject);
  child.once('exit', code => code === 0 ? accept() : reject(new Error(`Forest Cook exit ${code}`)));
});
