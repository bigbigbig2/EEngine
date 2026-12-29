/** Actual same-command reflection frontier stored in the unused tail of the existing hit-work allocation. */
export const REFL_RETAINED_HEADER_BYTES = 64;
export const REFL_RETAINED_FIXED_WORDS = 32; // next ray12 + primary ray12 + true origin4 + original receipt4
export function reflectionRetainedFrontierLayout(bufferBytes, chunkCount, pathBytes, alignment) {
    const start = Math.ceil(chunkCount * 16 / alignment) * alignment, stride = pathBytes + REFL_RETAINED_FIXED_WORDS * 4;
    return { offset: start, capacity: Math.max(0, Math.min(chunkCount, Math.floor((bufferBytes - start - REFL_RETAINED_HEADER_BYTES) / stride))), stride };
}
/** The common arena is SoA. Only persistent path state survives a query-leg
 * boundary: BasePath, actual medium stack and sky source. Medium event fields
 * are transient on the NEXT actual frontier and are recomputed there. */
export function reflectionPersistentPathBytes(dielectric, medium, uniformStack = false) {
    return 64 + (dielectric ? (uniformStack ? 32 : 144) : 0) + (medium ? 16 : 0);
}
const REFL_RETAINED_PATH_BANKS_WGSL = /* wgsl */ `
fn retained_path_words()->u32{
 let flags=paths[1];return 16u+select(0u,select(36u,8u,(flags&1u)!=0u),(flags&2u)!=0u)+select(0u,4u,(flags&4u)!=0u);
}
fn retained_path_word(i:u32,k:u32)->u32{
 let cap=paths[0];let flags=paths[1];let dielectric=(flags&2u)!=0u;let packedStack=(flags&1u)!=0u;
 if k<16u{return 4u+i*16u+k;}
 if dielectric&&k<20u{return 4u+cap*16u+i*4u+k-16u;}
 let stackWords=select(32u,4u,packedStack);
 if dielectric&&k<20u+stackWords{return 4u+cap*20u+i*stackWords+k-20u;}
 let persistent=select(16u,select(52u,24u,packedStack),dielectric);
 return 4u+cap*persistent+i*4u+k-persistent;
}
`;
export const REFL_RETAINED_CAPTURE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> actual:vec4u;
@group(0) @binding(1) var<storage,read> map:array<u32>;
@group(0) @binding(2) var<storage,read> nextRays:array<u32>;
@group(0) @binding(3) var<storage,read> paths:array<u32>;
@group(0) @binding(4) var<storage,read> primaryRays:array<u32>;
@group(0) @binding(5) var<storage,read> origins:array<u32>;
@group(0) @binding(6) var<storage,read_write> receipts:array<vec4u>;
@group(0) @binding(7) var<storage,read_write> carry:array<atomic<u32>>;
@group(0) @binding(8) var<uniform> chunk:vec4u;
@group(0) @binding(9) var<storage,read_write> counts:array<atomic<u32>>;
${REFL_RETAINED_PATH_BANKS_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=actual.w || i>=arrayLength(&map){return;}let original=map[i];
 let n=arrayLength(&receipts);if original>=n{atomicAdd(&counts[397],1u);return;}let words=retained_path_words();let stride=words+32u;
 if original>=paths[0]||paths[retained_path_word(original,0u)]!=1u||paths[retained_path_word(original,1u)]!=i{atomicAdd(&counts[397],1u);return;}
 let capacity=min(n,(arrayLength(&carry)-16u)/stride);
 let slot=atomicAdd(&carry[12],1u);
 if slot>=capacity{atomicAdd(&counts[397],1u);atomicAdd(&counts[398],1u);return;}
 let base=16u+slot*stride;
 for(var j=0u;j<words;j++){atomicStore(&carry[base+j],paths[retained_path_word(original,j)]);}
 for(var j=0u;j<12u;j++){atomicStore(&carry[base+words+j],nextRays[i*12u+j]);atomicStore(&carry[base+words+12u+j],primaryRays[original*12u+j]);}
 for(var j=0u;j<4u;j++){atomicStore(&carry[base+words+24u+j],origins[original*4u+j]);atomicStore(&carry[base+words+28u+j],receipts[original][j]);}
 atomicStore(&carry[base+words+31u],(chunk.y+original)|0x40000000u);
 receipts[original].w=0x80000000u;atomicAdd(&counts[399],1u);
 atomicMax(&carry[0],(slot+32u)/32u);atomicMax(&carry[3],slot+1u);
 atomicMax(&carry[4],(slot+64u)/64u);atomicMax(&carry[7],slot+1u);atomicMax(&carry[8],1u);
}
`;
export const REFL_RETAINED_RESTORE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage,read_write> carry:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read_write> map:array<u32>;
@group(0) @binding(2) var<storage,read_write> nextRays:array<u32>;
@group(0) @binding(3) var<storage,read_write> paths:array<u32>;
@group(0) @binding(4) var<storage,read_write> primaryRays:array<u32>;
@group(0) @binding(5) var<storage,read_write> origins:array<u32>;
@group(0) @binding(6) var<storage,read_write> receipts:array<vec4u>;
@group(0) @binding(7) var<storage,read_write> outgoing:array<vec4u>;
${REFL_RETAINED_PATH_BANKS_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let n=arrayLength(&receipts);if i>=n{return;}let count=atomicLoad(&carry[3]);
 if i>=count{for(var j=0u;j<12u;j++){nextRays[i*12u+j]=0u;}return;}
 let words=retained_path_words();let stride=words+32u;let base=16u+i*stride;
 for(var j=0u;j<words;j++){paths[retained_path_word(i,j)]=atomicLoad(&carry[base+j]);}
 paths[retained_path_word(i,1u)]=i; map[i]=i; outgoing[i]=vec4u(0u);
 for(var j=0u;j<12u;j++){nextRays[i*12u+j]=atomicLoad(&carry[base+words+j]);primaryRays[i*12u+j]=atomicLoad(&carry[base+words+12u+j]);}
 for(var j=0u;j<4u;j++){origins[i*4u+j]=atomicLoad(&carry[base+words+24u+j]);receipts[i][j]=atomicLoad(&carry[base+words+28u+j]);}
}
`;
