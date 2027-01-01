#!/usr/bin/env node
// Optional local-link hygiene only. No design stage, evidence gate or GPU work.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const paths = [...new Set(execFileSync('git', ['ls-files','--cached','--others','--exclude-standard','-z','--','*.md'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean))];
const files = paths.filter(path => existsSync(resolve(root,path)) && !path.includes('/references/upstream/') && !path.startsWith('engine/tests/oracle/reference/'));
let checked = 0, failed = 0;
for (const file of files) {
  const text = readFileSync(resolve(root,file),'utf8').replace(/```[\s\S]*?```/g,'').replace(/`[^`\n]*`/g,'');
  for (const item of text.matchAll(/\]\((?:<([^>\r\n]+)>|([^\)\s]+))\)/g)) {
    const target = (item[1] ?? item[2]).split('#')[0];
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) continue;
    checked++;
    let decoded;
    try { decoded = decodeURI(target); } catch { decoded = target; }
    if (!existsSync(resolve(root,dirname(file),decoded))) { console.error(`${file}: broken link: ${target}`); failed++; }
  }
}
console.log(`${failed ? 'FAIL' : 'PASS'} docs: ${files.length} files, ${checked} local links`);
process.exitCode = failed ? 1 : 0;
