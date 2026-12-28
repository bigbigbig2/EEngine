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

// Private scheduling tail. The four public diagnostic words stay unchanged.
// Only prior measured demand affects admission; current receiver identity and
// exact eligibility are still evaluated by the producer. Spill remains exact.
export function giReceiverScheduleBytes(logicalW:number,logicalH:number):number {
  return 4*(4+3*Math.ceil(logicalW/16)*Math.ceil(logicalH/16));
}
export function giReceiverScheduleWgsl():string {return /* wgsl */ `
struct ReceiverScheduleParams {dims:vec4u,pixelGrid:vec4u,flags:vec4u,prevGrid:vec4u,prevViewProjection:mat4x4f,exposureScale:vec4f}
@group(0) @binding(0) var<uniform> p:ReceiverScheduleParams;
@group(0) @binding(1) var<storage,read_write> counts:array<atomic<u32>>;
var<workgroup> prefix:array<u32,256>;
fn proportionalBoundary(n:u32,total:u32,capacity:u32)->u32 {
  if n==0u {return 0u;} if n>=total {return capacity;}
  return min(capacity,u32(floor(f32(n)/f32(total)*f32(capacity))));
}
@compute @workgroup_size(256) fn gi_receiver_schedule(@builtin(local_invocation_index) lid:u32){
  let grid=(p.pixelGrid.xy+vec2u(15u))/16u;
  let groups=max(grid.x*grid.y,1u);
  let chunk=(groups+255u)/256u;
  let begin=min(lid*chunk,groups);let end=min(begin+chunk,groups);
  var count=0u;for(var g=begin;g<end;g++){count+=min(192u,atomicLoad(&counts[4u+g]));}
  prefix[lid]=count;workgroupBarrier();
  for(var stride=1u;stride<256u;stride*=2u){
    var add=0u;if lid>=stride {add=prefix[lid-stride];}
    workgroupBarrier();prefix[lid]+=add;workgroupBarrier();
  }
  var before=prefix[lid]-count;
  let total=prefix[255];let capacity=atomicLoad(&counts[3]);
  let uniformQuota=total==0u||p.flags.x!=0u;
  // First/reset frame: uniformly reserve. Steady-state: distribute proportionally
  // to actual fine demand; reserve any excess uniformly for newly visible work.
  let proportional=select(min(total,capacity),0u,uniformQuota);
  let spare=capacity-proportional;
  for(var g=begin;g<end;g++){
    let actual=min(192u,atomicLoad(&counts[4u+g]));
    let next=before+actual;
    var base=g*(spare/groups)+min(g,spare%groups);
    var size=spare/groups+u32(g<spare%groups);
    if proportional>0u {
      let a=proportionalBoundary(before,total,proportional);
      let b=proportionalBoundary(next,total,proportional);
      base+=a;size+=b-a;
    }
    atomicStore(&counts[4u+groups+2u*g],base);
    atomicStore(&counts[5u+groups+2u*g],size);
    before=next;
  }
}
`;}
