/** Current scoped photon endpoint ABI. No view area or pre-exposure.
 * Header [0..3] indirect xyz/attempted events; [4] event capacity;
 * [5] unknown paths; [6] event overflow; [7] provisional event count;
 * [8] support-row slots (8-row aligned); [9] actual jobs;
 * [10] unrepresented positive jobs. Support rows precede event rows.
 */
export const CAUSTIC_WORLD_EVENT_BYTES=96;
export const CAUSTIC_WORLD_HEADER_BYTES=256;
export const CAUSTIC_WORLD_PATH_SOLID_CHAIN=1;
export const CAUSTIC_WORLD_ESTIMATOR_PROVISIONAL=2;
export const CAUSTIC_WORLD_DIFFERENTIAL_VALID=4;
export const CAUSTIC_WORLD_PHYSICAL_EVENT=8;
export const CAUSTIC_WORLD_PUNCTUAL=16;
export const CAUSTIC_WORLD_DELTA_CHAIN=32;
/** Actual zero-radius point/spot and source-adjacent sampled Dirac interface. */
export const CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA=64;
export const CAUSTIC_WORLD_EVENT_WGSL=/* wgsl */`
struct CausticWorldEvent {
 p_baryU:vec4f,
 Ng_baryV:vec4f,
 wi_footprint:vec4f,
 flux_measure:vec4f, // RGB weighted source radiant flux W; w area / solid angle cell measure
 identity:vec4u, // receiver ordinal, material, product, generation
 source:vec4u, // original primitive, actual emitter job index, lattice index, path flags
}
struct CausticWorldPathSupport {
 boundsMin:vec4f, // xyz nominated first-caster domain, w bits: nomination / source measure domain flags
 boundsMax:vec4f, // xyz nominated domain, w bits: source kind (sun=0, point=1, spot=2, rect=3)
 sourceOriginMeasure:vec4f, // actual emitter origin, base quadrature cell measure
 sourceRadiometryCount:vec4f, // actual emitted source radiometry, w bits: planned photon count
 caster:vec4u, // nominated actual ordinal/material/product/generation
 source:vec4u, // actual source Node3D id (typed sun uses ffffffff), version, unresolved/settled counts
}
`;
export const CAUSTIC_WORLD_WRITE_WGSL=/* wgsl */`
${CAUSTIC_WORLD_EVENT_WGSL}
struct CausticWorldSlot {
 a:vec4f,b:vec4f,c:vec4f,d:vec4f,identity:vec4u,source0:u32,source1:u32,source2:atomic<u32>,source3:atomic<u32>
}
struct CausticWorldArena {args:array<atomic<u32>,64>,events:array<CausticWorldSlot>}
fn caustic_world_job_pending(job:u32){
 atomicAdd(&caustic_world.args[5],1u);
 if job<atomicLoad(&caustic_world.args[9]){atomicAdd(&caustic_world.events[job].source2,1u);}
}
fn caustic_world_job_settled(job:u32){
 if job<atomicLoad(&caustic_world.args[9]){atomicAdd(&caustic_world.events[job].source3,1u);}
}
fn caustic_world_append(e:CausticWorldEvent){
 let slot=atomicAdd(&caustic_world.args[3],1u);
 let base=atomicLoad(&caustic_world.args[8]);let cap=atomicLoad(&caustic_world.args[4]);
 if slot>=cap||base>=arrayLength(&caustic_world.events)||slot>=arrayLength(&caustic_world.events)-base{
  atomicAdd(&caustic_world.args[6],1u);if e.source.y<atomicLoad(&caustic_world.args[9]){atomicAdd(&caustic_world.events[e.source.y].source2,1u);}return;
 }
 let i=base+slot;
 caustic_world.events[i].a=e.p_baryU;caustic_world.events[i].b=e.Ng_baryV;caustic_world.events[i].c=e.wi_footprint;caustic_world.events[i].d=e.flux_measure;
 caustic_world.events[i].identity=e.identity;caustic_world.events[i].source0=e.source.x;caustic_world.events[i].source1=e.source.y;
 atomicStore(&caustic_world.events[i].source2,e.source.z);atomicStore(&caustic_world.events[i].source3,e.source.w);
 atomicMax(&caustic_world.args[0],slot/64u+1u);
 if (e.source.w&2u)!=0u{atomicAdd(&caustic_world.args[7],1u);}
}
`;
