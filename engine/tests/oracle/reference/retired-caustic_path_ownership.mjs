// Independent historical reference, originally engine/src/shaders/lighting/caustic_path_ownership.ts at 08495d88d.
// Exact ES2022 output of the former source; only module/asset paths relocated.
/** Conservative private one-solid path class, shared by source partition
 * and forward photon products. This is not an admission certificate by itself.
 * Only a current complete per-source/domain proof can transfer ownership.
 * The current world-photon product does not yet publish that proof. */
export const CAUSTIC_PATH_PHASE = Object.freeze({
    ineligible: 0, awaitEntry: 1, inside: 2, exited: 3, rejected: 4
});
export const CAUSTIC_PATH_EVENT = Object.freeze({
    transmission: 1, reflection: 2, other: 3
});
export const CAUSTIC_PATH_PROOF = Object.freeze({
    sourceMeasureComplete: 1, casterGeometryComplete: 2, materialComplete: 4,
    actualVisibilityMediumComplete: 8, noUnknownOrOverflow: 16,
    receivingEstimatorOwnsClass: 32, disjointSourcePartition: 64
});
export const CAUSTIC_PATH_ALL_PROOF = 127;
const ZERO = Object.freeze([0, 0, 0, 0]);
const equal = (a, b) => a.every((value, i) => value === b[i]);
export function beginCausticPathClass(actualDiffuseDeparture, receiver, receiverDomain) {
    return { phase: actualDiffuseDeparture && receiverDomain !== 0 ? 1 : 0, caster: ZERO, interfaces: 0, receiver, receiverDomain };
}
/** Walk a reverse path starting at its actual diffuse departure. An exterior
 * reflection, other lobe, repeated unrelated caster or incomplete interface
 * cannot be claimed by the current forward transmitted-solid estimator. */
export function advanceCausticPathClass(path, event, caster, entering, qualified) {
    const reject = () => ({ ...path, phase: 4 });
    if (!qualified || path.interfaces === 0xffffffff)
        return reject();
    if (path.phase === 1 && event === 1 && entering)
        return { ...path, phase: 2, caster, interfaces: path.interfaces + 1 };
    if (path.phase === 2 && equal(path.caster, caster)) {
        if (event === 2)
            return { ...path, interfaces: path.interfaces + 1 };
        if (event === 1 && !entering)
            return { ...path, phase: 3, interfaces: path.interfaces + 1 };
    }
    return reject();
}
export function causticPathOwned(path, source, measureDomain, commandId, leaseSerial, proof) {
    return path.phase === 3 && path.interfaces >= 2 && !!proof && proof.commandId === commandId && proof.leaseSerial === leaseSerial &&
        measureDomain !== 0 && proof.measureDomain === measureDomain && (proof.flags & CAUSTIC_PATH_ALL_PROOF) === CAUSTIC_PATH_ALL_PROOF &&
        equal(path.caster, proof.caster) && equal(source, proof.source) && path.receiverDomain !== 0 && path.receiverDomain === proof.receiverDomain && equal(path.receiver, proof.receiver);
}
export const CAUSTIC_PATH_OWNERSHIP_WGSL = /*wgsl*/ `
struct CausticPathClass {phase:u32,interfaces:u32,caster:vec4u,receiver:vec4u,receiverDomain:u32}
struct CausticPathOwnershipProof {commandId:u32,leaseSerial:u32,flags:u32,measureDomain:u32,source:vec4u,caster:vec4u,receiver:vec4u,receiverDomain:u32}
fn caustic_ownership_begin(actualDiffuseDeparture:bool,receiver:vec4u,receiverDomain:u32)->CausticPathClass{
 return CausticPathClass(select(0u,1u,actualDiffuseDeparture&&receiverDomain!=0u),0u,vec4u(0),receiver,receiverDomain);
}
fn caustic_ownership_advance(old:CausticPathClass,event:u32,caster:vec4u,entering:bool,qualified:bool)->CausticPathClass{
 var p=old;
 if qualified&&p.interfaces!=0xffffffffu{
   if p.phase==1u&&event==1u&&entering{return CausticPathClass(2u,p.interfaces+1u,caster,p.receiver,p.receiverDomain);}
   if p.phase==2u&&all(p.caster==caster){
     if event==2u{p.interfaces++;return p;}
     if event==1u&&!entering{p.interfaces++;p.phase=3u;return p;}
   }
 }
 p.phase=4u;return p;
}
fn caustic_path_owned(p:CausticPathClass,source:vec4u,measureDomain:u32,commandId:u32,leaseSerial:u32,proof:CausticPathOwnershipProof)->bool{
 return p.phase==3u&&p.interfaces>=2u&&measureDomain!=0u&&proof.commandId==commandId&&proof.leaseSerial==leaseSerial&&
   proof.measureDomain==measureDomain&&(proof.flags&127u)==127u&&all(p.caster==proof.caster)&&all(source==proof.source)&&p.receiverDomain!=0u&&p.receiverDomain==proof.receiverDomain&&all(p.receiver==proof.receiver);
}
`;
