/** Private sparse direct-source product. For every actual 4x4 tile, the
 * chosen raster pixel is the actual stochastic request donor at this frame.
 * All valid pixels are visited exactly once in sixteen frames. */
export const NATIVE_DIRECT_SOURCE_PIXEL_WGSL=/* wgsl */`
fn native_direct_source_pixel(tile:vec2u,frame:u32,compact:bool)->vec2u {
 if compact{
   let q=tile*2u+vec2u((frame>>2u)&1u,(frame>>3u)&1u);
   return vec2u((q.x<<1u)|((frame^q.y)&1u),(q.y<<1u)|(((frame>>1u)^q.x)&1u));
 }
 let q=vec2u(tile.x*2u+((frame>>1u)&1u),tile.y*4u+((frame>>2u)&3u));
 return vec2u((q.x<<1u)|((frame^q.y)&1u),q.y);
}
fn native_direct_source_tile_index(tile:vec2u,width:u32)->u32{return tile.y*((width+3u)>>2u)+tile.x;}
`;
export function nativeDirectSourcePixel(tx:number,ty:number,frame:number,compact:boolean):readonly[number,number]{
 if(compact){
   const x=tx*2+((frame>>>2)&1),y=ty*2+((frame>>>3)&1);
   return [x*2+((frame^y)&1),y*2+(((frame>>>1)^x)&1)];
 }
 const x=tx*2+((frame>>>1)&1),y=ty*4+((frame>>>2)&3);
 return [x*2+((frame^y)&1),y];
}
export function nativeDirectSourcePacketBytes(width:number,height:number):number{
 return Math.ceil(width/4)*Math.ceil(height/4)*16;
}
