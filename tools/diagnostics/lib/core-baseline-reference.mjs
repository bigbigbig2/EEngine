// Explicit historical producer identity resolution, never a general stale-input bypass.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {resolve,relative,join} from "node:path";
import {readFileSync} from "node:fs";
import {referenceFile,verifyFlagshipManifest} from "./reference-cache.mjs";
const PROVEN_PRODUCERS=Object.freeze({
  "tools/diagnostics/oracles/t1-cycles/render_flagship_refs.py":"ae07ea9f2bb6d2ef9e45c169f7b2c52679217a7f",
  "tools/diagnostics/lib/flagship_contract.py":"0f450d5c2013647c7a10743ad3ee8bcb0b626689"
});
const hash=x=>createHash("sha256").update(x).digest("hex");
export function verifyCoreBaselineReference(root,directory,manifest,scene) {
  const resolutions=new Map();
  const dependencyIdentity=(path,expected)=>{
    const actual=referenceFile(path);
    if(actual.sha256===expected.sha256&&actual.bytes===expected.bytes)return actual;
    const repoPath=relative(resolve(root),resolve(path)).replaceAll("\\","/");
    const commit=PROVEN_PRODUCERS[repoPath];
    if(!commit)return actual;
    const bytes=execFileSync("git",["show",commit+":"+repoPath],{cwd:root,maxBuffer:4*1024*1024});
    const crlf=Buffer.from(bytes.toString("utf8").replace(/\r?\n/g,"\r\n"));
    for(const candidate of [bytes,crlf]){
      if(candidate.length===expected.bytes&&hash(candidate)===expected.sha256){
        const found={path,bytes:candidate.length,sha256:hash(candidate)};
        resolutions.set(repoPath,{commit,...found,lineEndings:candidate===bytes?"git-bytes":"CRLF"});
        return found;
      }
    }
    return actual;
  };
  const current=JSON.parse(readFileSync(join(root,".local/assets/blender-"+scene,"scene-info.json"),"utf8"));
  const currentCanonicalSha=current.cook?.source?.sha256??null;
  const expectedCanonicalSha=manifest.canonical?.input?.request?.files?.[0]?.sha256??null;
  const sameCanonical=currentCanonicalSha!==null&&currentCanonicalSha===expectedCanonicalSha;
  const domains=sameCanonical?["source","canonical"]:["source"];
  verifyFlagshipManifest(directory,manifest,{domains,dependencyIdentity});
  return {kind:"historical-physical-reference-identity",scene,domains,manifest:referenceFile(join(directory,"manifest.json")),linearKey:manifest.linearKey,
    canonicalKey:sameCanonical?manifest.canonicalKey:null,currentCanonicalSha,expectedCanonicalSha,
    canonicalQualification:sameCanonical?"HISTORICAL_INPUT_IDENTICAL":"CURRENT_B_REQUIRED",historicalProducerResolutions:[...resolutions.values()]};
}
