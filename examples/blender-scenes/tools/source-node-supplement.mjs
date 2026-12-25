/** Add a read-only Blender metadata supplement to an already authenticated
 * source contract release. Old material payloads, digests and slot/release IDs
 * are preserved byte-for-byte. Writes an independent output, never in place. */
import {readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
const [sourcePath,suppPath,outputPath]=process.argv.slice(2).map(p=>resolve(p));
if(!sourcePath||!suppPath||!outputPath||sourcePath===outputPath)throw Error("Usage: source-node-supplement.mjs old-scene-info.json supplement.json new-scene-info.json");
const [source,supp]=await Promise.all([sourcePath,suppPath].map(async p=>JSON.parse(await readFile(p,"utf8"))));
const sha=b=>createHash("sha256").update(b).digest("hex"),isHash=h=>typeof h==="string"&&/^[a-f0-9]{64}$/.test(h);
if(supp.schema!=="eengine-source-node-supplement-v1"||!isHash(supp.blendSha256))throw Error("Invalid original blend identity");
const byName=new Map(supp.materials.map(m=>[m.material,m]));
if(byName.size!==supp.materials.length)throw Error("Duplicate supplement material");
const entries=source.sourceMaterialBinding?.entries??[];
if(source.sourceMaterialContracts?.length!==entries.length)throw Error("Missing original cooked material binding");
let count=0;
for(const e of source.sourceMaterialContracts){
 if(sha(e.payload)!==e.digest||entries.filter(b=>b.exportMaterial===e.material&&b.digest===e.digest).length!==1)throw Error("Old source binding mismatch");
 const c=JSON.parse(e.payload),m=byName.get(e.material);
 if(c.kind!=="independent-closure-mix"){
  if(m)throw Error("Unexpected supplement for non-independent source");
  continue;
 }
 if(!m||m.contractDigest!==e.digest||m.library&&!isHash(m.librarySha256))throw Error("Missing source node supplement for "+e.material);
 const payload=JSON.stringify({schema:supp.schema,blenderVersion:supp.blenderVersion,blendSha256:supp.blendSha256,...m});
 e.nodeSupplement={payload,digest:sha(payload)};
 count++;
}
if(count!==byName.size)throw Error("Unmatched source supplements");
await writeFile(outputPath,JSON.stringify(source,null,2)+"\n",{flag:"wx"});
console.log("verified supplemental contracts",count,sha(await readFile(outputPath)));
