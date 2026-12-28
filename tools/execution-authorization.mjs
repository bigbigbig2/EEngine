import { relative, resolve, isAbsolute } from "node:path";

export const GPU_AUTHORIZATION_ENV="EENGINE_GPU_AUTHORIZATION";
export const FULL_TEST_AUTHORIZATION_ENV="EENGINE_FULL_TEST_AUTHORIZATION";
export function scopedEntry(repoRoot,entry=process.argv[1]){
  if(!entry)return null;
  const key=relative(resolve(repoRoot),resolve(entry)).replaceAll("\\","/");
  return key && !key.startsWith("../") && !isAbsolute(key) ? key : null;
}
export function authorizationMarker(entry){return "USER_APPROVED_CURRENT_RUN:"+entry;}
export function requireScopedAuthorization(repoRoot,{kind="GPU",entry=process.argv[1],env=process.env}={}){
  const key=scopedEntry(repoRoot,entry);
  if(kind!=="FULL_TEST"){
    return key??"authorized";
  }
  const variable=FULL_TEST_AUTHORIZATION_ENV;
  if(!key||env[variable]!==authorizationMarker(key))throw new Error(
    kind+" execution denied: obtain NEW explicit user approval for this exact current run before setting "+variable+" to USER_APPROVED_CURRENT_RUN:"+String(key)+". Never infer approval from workflow/docs, previous runs or another entry.");
  return key;
}
