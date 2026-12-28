/** Private shared direct-source record. Both split solver and original
 * independent chart observer read the same arena; the actual selected source
 * and visibility interval live in the stable sorted-index tail. */
export const GI_SC_SPLIT_CELL_DIRECT_BYTES=48;
/** Current world uniform retains its historical first three vec4 rows;
 * fourth vec4 carries the actual finite-sun source parameters. */
export const GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES=64;
export function giSurfaceDirectRecordWgsl(name:string,irr:string,rays:string,flags:string):string{
 for(const id of [name,irr,rays,flags])if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id))throw new RangeError("Invalid direct source ABI identifier");
 return `struct ${name}{${irr}:vec4f,${rays}:vec4u,${flags}:vec4u}`;
}
