/** Bounded, read-only header/manifest inspection of the official scene. */
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const out = resolve(process.argv[2] ?? 'D:/data/opensourceModel/forest/audit-2026-11-14-independent');
const url = 'https://samg-coder.github.io/solstice-scene-forest/forest.solstice';
await mkdir(out, { recursive: true });
async function range(first, bytes) {
  const r = await fetch(url, { headers: { Range: `bytes=${first}-${first+bytes-1}` } });
  if (r.status !== 206) { await r.body.cancel(); throw new Error('Server did not honor bounded Range'); }
  if (Number(r.headers.get('content-length')) !== bytes) { await r.body.cancel(); throw new Error('Invalid range length'); }
  return Buffer.from(await r.arrayBuffer());
}
const header = await range(0, 32);
if (header.subarray(0,8).toString() !== 'SOLSTICE' || header.readUInt32LE(8)!==4) throw new Error('Unknown scene format');
const offset = Number(header.readBigUInt64LE(16)), bytes = Number(header.readBigUInt64LE(24));
if (offset!==32 || bytes>16*1024**2) throw new Error('Manifest exceeds diagnostic admission');
const packed = await range(offset,bytes), raw = inflateRawSync(packed,{maxOutputLength:128*1024**2});
await writeFile(resolve(out,'solstice-forest-manifest.deflate'),packed);
let at=0;
const take=n=>{const start=at;at+=n;if(at>raw.length)throw new Error('Short manifest');return raw.subarray(start,at);};
const u32=()=>take(4).readUInt32LE(0),u64=()=>Number(take(8).readBigUInt64LE(0));
const slice=stride=>{const count=u64();if(!Number.isSafeInteger(count*stride)||count*stride>128*1024**2)throw new Error('Slice exceeds limit');take(count*stride);return count;};
const result={url,version:4,headerBytes:32,manifestEncodedBytes:bytes,manifestDecodedBytes:raw.length,
  manifestSha256:createHash('sha256').update(packed).digest('hex'),
  clusters:slice(48),nodes:slice(48),sets:slice(32),generated:slice(4),pages:slice(32),pinnedPages:u32(),
  pinnedRawBytes:slice(1),meshes:slice(36),instances:slice(72),materials:slice(64),lights:slice(32)};
const hasView=u32();const view=take(20);result.viewpoint={present:hasView,values:[0,1,2,3,4].map(i=>view.readFloatLE(i*4))};
Object.assign(result,{hierarchyDepth:u32(),logicalTriangles:u64(),uniqueTriangles:u64(),textureSize:u32(),textureEncoding:u32(),textureLayers:u32(),parsedPrefixBytes:at,
  sourceRevision:'cf9b382e90d7da65563841f4b75203c228c2a499',
  scope:'header + manifest prefix only; full-file SHA from official release metadata, not independently hashed; no GPU benchmark'});
await writeFile(resolve(out,'solstice-forest-manifest.json'),JSON.stringify(result,null,2)+'\n');
console.log(result);
