/** Cold/ungated diagnostic fallback. Normal actual frontiers clear these
 * queues and the material counter in the already existing physical tail. */
export const GI_SECONDARY_LOCAL_BROAD_RESET_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> world:array<u32>;
@group(0) @binding(1) var<storage,read_write> materials:array<u32>;
@group(0) @binding(2) var<storage,read_write> extension:vec4u;
@compute @workgroup_size(1) fn main(){
 for(var i=0u;i<12u;i++){let v=select(0u,1u,(i&3u)==1u||(i&3u)==2u);world[i]=v;materials[i]=v;}
 world[12u]=0u;world[13u]=0u;world[15u]=0u;materials[15u]=0u;
 extension=vec4u(0u);
}
`;
