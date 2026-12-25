// Private compact receiver addressing. Every admitted record keeps the original
// 40-byte exact payload. Directory stores one u32 per logical 4x4 parent; this
// is packed into the prefix of SH0 atlas, so no public sampled binding grows.
export const GI_RECEIVER_ATLAS_ADDRESS_WGSL = /* wgsl */ `
fn gi_receiver_parent_grid(logical:vec2u)->vec2u { return (logical+vec2u(1u))>>vec2u(1u); }
fn gi_receiver_parent_count(logical:vec2u)->u32 { let p=gi_receiver_parent_grid(logical); return p.x*p.y; }
fn gi_receiver_directory_texels(logical:vec2u)->u32 {let p=gi_receiver_parent_grid(logical);return ((p.x+3u)/4u)*p.y;}
fn gi_receiver_coord(index:u32,width:u32)->vec2i {return vec2i(i32(index%width),i32(index/width));}
fn gi_receiver_is_atlas(sh0:texture_2d<u32>,receiverMeta:texture_2d<f32>)->bool {return any(textureDimensions(sh0)!=textureDimensions(receiverMeta));}
// status 1=actual record, 0=deliberate coarse absence, 2=current-only spill.
fn gi_receiver_address(sh0:texture_2d<u32>,receiverMeta:texture_2d<f32>,logical:vec2u,at:vec2i)->vec2u {
  if any(at<vec2i(0)) || any(at>=vec2i(logical)) {return vec2u(0u);}
  if !gi_receiver_is_atlas(sh0,receiverMeta) {return vec2u(1u,u32(at.y)*logical.x+u32(at.x));}
  let a=vec2u(at);let p=a>>vec2u(1u);let grid=gi_receiver_parent_grid(logical);
  let parent=p.y*grid.x+p.x;let child=(a.x&1u)+2u*(a.y&1u);
  if child==0u {return vec2u(1u,parent);}
  let word=textureLoad(sh0,gi_receiver_coord(p.y*((grid.x+3u)/4u)+p.x/4u,textureDimensions(sh0).x),0)[p.x&3u];
  let status=(word>>(17u+2u*(child-1u)))&3u;
  if status==1u {
    var offset=0u;for(var k=1u;k<child;k++) {offset+=u32(((word>>(17u+2u*(k-1u)))&3u)==1u);}
    return vec2u(1u,gi_receiver_parent_count(logical)+(word&0x1ffffu)+offset);
  }
  return vec2u(status,parent);
}
// spill provenance stores actual representative xy in its 2x2 receiver and
// actual dynamic classification. Current-only fallback must not guess either.
fn gi_receiver_spill_info(sh0:texture_2d<u32>,receiverMeta:texture_2d<f32>,logical:vec2u,at:vec2u)->vec2u {
  if !gi_receiver_is_atlas(sh0,receiverMeta) {return vec2u(0u);}
  let addr=gi_receiver_address(sh0,receiverMeta,logical,vec2i(at));
  if addr.x!=2u {return vec2u(0u);}
  let p=at>>vec2u(1u);let grid=gi_receiver_parent_grid(logical);
  let child=(at.x&1u)+2u*(at.y&1u);
  let info=textureLoad(sh0,gi_receiver_coord(p.y*((grid.x+3u)/4u)+p.x/4u,textureDimensions(sh0).x),0)[p.x&3u];
  return vec2u(1u,(info>>(23u+(child-1u)*3u))&7u);
}
fn gi_receiver_load_meta(sh0:texture_2d<u32>,receiverMeta:texture_2d<f32>,logical:vec2u,at:vec2i)->vec4f {
  let addr=gi_receiver_address(sh0,receiverMeta,logical,at);
  if addr.x==0u {return vec4f(0.0,0.0,1.0,-1.0);}
  if addr.x==2u {return vec4f(0.0,0.0,1.0,-2.0);}
  if addr.x==3u {return vec4f(0.0);}
  return textureLoad(receiverMeta,gi_receiver_coord(addr.y,textureDimensions(receiverMeta).x),0);
}
fn gi_receiver_load_sh0(sh0:texture_2d<u32>,receiverMeta:texture_2d<f32>,logical:vec2u,at:vec2i)->vec4u {
  let addr=gi_receiver_address(sh0,receiverMeta,logical,at);
  if addr.x!=1u {return vec4u(0u);}
  let prefix=select(0u,gi_receiver_directory_texels(logical),gi_receiver_is_atlas(sh0,receiverMeta));
  return textureLoad(sh0,gi_receiver_coord(addr.y+prefix,textureDimensions(sh0).x),0);
}
fn gi_receiver_load_sh1(sh0:texture_2d<u32>,sh1:texture_2d<u32>,receiverMeta:texture_2d<f32>,logical:vec2u,at:vec2i)->vec4u {
  let addr=gi_receiver_address(sh0,receiverMeta,logical,at);
  if addr.x!=1u {return vec4u(0u);}
  return textureLoad(sh1,gi_receiver_coord(addr.y,textureDimensions(sh1).x),0);
}
`;

export function giReceiverAtlasLayout(width:number,height:number,fineCapacity:number) {
  const logicalWidth=Math.max(1,Math.ceil(width/2)),logicalHeight=Math.max(1,Math.ceil(height/2));
  const parentCount=Math.ceil(logicalWidth/2)*Math.ceil(logicalHeight/2);
  const maxFine=logicalWidth*logicalHeight-parentCount;
  const fine=Math.min(maxFine,0x1ffff,Math.max(0,Math.floor(fineCapacity)));
  const directoryTexels=Math.ceil(Math.ceil(logicalWidth/2)/4)*Math.ceil(logicalHeight/2),records=parentCount+fine;
  const atlasWidth=Math.min(1024,Math.max(1,logicalWidth));
  const recordHeight=Math.ceil(records/atlasWidth),sh0Height=recordHeight+Math.ceil(directoryTexels/atlasWidth);
  return {logicalWidth,logicalHeight,parentCount,fineCapacity:fine,directoryTexels,atlasWidth,sh0Height,recordHeight,bytes:2*atlasWidth*(16*sh0Height+24*recordHeight)};
}
