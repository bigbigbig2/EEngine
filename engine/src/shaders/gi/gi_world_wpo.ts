import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import {
  WORLD_WPO_AUX_MAGIC, WORLD_WPO_AUX_READY, WORLD_WPO_AUX_HAS_COLOR,
  WORLD_WPO_AUX_HEADER_WORDS, WORLD_WPO_AUX_ROW_WORDS, WORLD_WPO_AUX_TRI_WORDS
} from "../../gpu/WorldWpoAuxAbi.js";
import { foliageWindConsumerWgsl } from "../foliage/foliage_wind.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";

/** Source decode and query operation share original normals and vertex color
 * weights. No repacking normalized floats into an approximation, no cached
 * deformed vertices, and no different shadow/query bending model. */
export const WORLD_WPO_V5_ATTR_WGSL = /* wgsl */ `
fn world_wpo_raw_normal(base: u32, meshlet: GeometryV5Meshlet, format: GeometryV5Format, vertex: u32) -> u32 {
  let stride = geometry_v5_aos_stride_words(format.mask, meshlet);
  if stride == 0u { return 0x7fff0000u; } // exact (0,1,0) fallback
  return geometry_v5_word(geometry_v5_aos_attr_word(base, meshlet) + vertex * stride);
}
fn world_wpo_raw_color(base: u32, meshlet: GeometryV5Meshlet, format: GeometryV5Format, vertex: u32) -> u32 {
  if (format.mask & 32u) == 0u || geometry_v5_aos_stride_words(format.mask, meshlet) != 6u { return 0xffffffffu; }
  return geometry_v5_word(geometry_v5_aos_attr_word(base, meshlet) + vertex * 6u + 4u);
}
fn world_wpo_unrotate_triangle(packed: u32) -> vec3u {
  let tri = vec3u(packed & 255u, (packed >> 8u) & 255u, (packed >> 16u) & 255u);
  let rot = (packed >> 24u) & 3u;
  if rot == 1u { return tri.zxy; }
  if rot == 2u { return tri.yzx; }
  return tri;
}
`;

/** One invocation per actually leased WPO meshlet. The CPU directory includes
 * only assets with a WindAnimated instance. Buffer is private and immutable
 * after this producer, usable from Core8's merged metadata arena without an
 * additional storage binding. Invalid rows remain not-ready. */
export function worldWpoAuxBuildWgsl(bankCount: number): string {
  return /* wgsl */ `
${residentGeometryBanks(0, 0, bankCount)}
@group(0) @binding(4) var<storage, read> world_wpo_directory: array<u32>;
@group(0) @binding(5) var<storage, read_write> world_wpo_aux: array<u32>;
const WPO_V5_FORMAT_ADDRESS: u32 = 0x80000000u;
var<private> wpo_dir_base: u32;
var<private> wpo_format_word: u32;
var<private> wpo_bank: u32;
fn geometry_v5_word(word: u32) -> u32 {
  let formatBase = WPO_V5_FORMAT_ADDRESS >> 2u;
  if word >= formatBase {
    return world_wpo_directory[wpo_dir_base + wpo_format_word + word - formatBase];
  }
  return resident_bank_word(wpo_bank, word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
${WORLD_WPO_V5_ATTR_WGSL}

@compute @workgroup_size(64)
fn build_world_wpo_aux(@builtin(global_invocation_id) id: vec3u) {
  if arrayLength(&world_wpo_aux) < ${WORLD_WPO_AUX_HEADER_WORDS}u ||
    world_wpo_aux[0u] != ${WORLD_WPO_AUX_MAGIC}u ||
    id.x >= world_wpo_aux[1u] { return; }
  let entry = ${WORLD_WPO_AUX_HEADER_WORDS}u + id.x * ${WORLD_WPO_AUX_ROW_WORDS}u;
  if entry > arrayLength(&world_wpo_aux) - ${WORLD_WPO_AUX_ROW_WORDS}u { return; }
  let dirBase = world_wpo_aux[entry];
  let row = world_wpo_aux[entry+1u];
  let out = world_wpo_aux[entry+2u];
  let triCount = world_wpo_aux[entry+3u];
  if triCount == 0u || triCount > 128u || out >= arrayLength(&world_wpo_aux) ||
    1u + triCount * ${WORLD_WPO_AUX_TRI_WORDS}u > arrayLength(&world_wpo_aux) - out { return; }
  world_wpo_aux[out] = 0u;
  let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  if dirBase >= arrayLength(&world_wpo_directory) || at > arrayLength(&world_wpo_directory) - dirBase ||
    28u > arrayLength(&world_wpo_directory) - dirBase - at { return; }
  if world_wpo_directory[dirBase+at+3u] != triCount ||
    world_wpo_directory[dirBase+at+19u] != world_wpo_aux[entry+4u] { return; }
  wpo_dir_base = dirBase;
  wpo_bank = world_wpo_directory[dirBase+at+20u];
  wpo_format_word = at + 24u;
  let base = world_wpo_directory[dirBase+at+21u];
  let payload = world_wpo_directory[dirBase+at+22u];
  let meshletOffset = ${OEGPACK_V4_GROUP_HEADER_BYTES}u +
    world_wpo_directory[dirBase+at+2u] * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
  if wpo_bank >= ${bankCount}u || payload < meshletOffset ||
    ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u > payload - meshletOffset { return; }
  let meshlet = geometry_v5_meshlet_header(base + meshletOffset);
  let format = geometry_v5_format(WPO_V5_FORMAT_ADDRESS);
  if meshlet.triangle_count != triCount { return; }
  for(var lane=0u;lane<triCount;lane++){
    let packed = resident_bank_word(wpo_bank, ((base+meshlet.triangle_byte_offset)>>2u)+lane);
    let corners = world_wpo_unrotate_triangle(packed);
    if any(corners >= vec3u(meshlet.vertex_count)) || ((packed>>24u)&3u)==3u {
      return;
    } else {
      let vertexBase = base+meshlet.vertex_byte_offset;
      let dst = out+1u+lane*${WORLD_WPO_AUX_TRI_WORDS}u;
      for(var i=0u;i<3u;i++){
        world_wpo_aux[dst+i]=world_wpo_raw_normal(vertexBase,meshlet,format,corners[i]);
        world_wpo_aux[dst+3u+i]=world_wpo_raw_color(vertexBase,meshlet,format,corners[i]);
      }
    }
  }
  world_wpo_aux[out]=${WORLD_WPO_AUX_READY}u | select(0u,${WORLD_WPO_AUX_HAS_COLOR}u,(format.mask&32u)!=0u);
}
`;
}

/** Read the same compact aux format either from its dedicated buffer or from
 * the existing Core8 metadata arena. The caller supplies arbitrary named
 * functions for bounded u32 word access and count. Missing or stale publication
 * is explicitly not valid; callers must report unresolved physical work.
 */
export function worldWpoAuxReadWgsl(readWord: string, wordCount: string): string {
  return /* wgsl */ `
struct WorldWpoTriangleAttrs {
  valid: bool,
  hasColor: bool,
  normal: vec3u,
  color: vec3u,
}
fn world_wpo_aux_triangle(directoryBase:u32,row:u32,primitive:u32)->WorldWpoTriangleAttrs {
  var result:WorldWpoTriangleAttrs;
  let count=${wordCount}();
  if count<${WORLD_WPO_AUX_HEADER_WORDS}u||${readWord}(0u)!=${WORLD_WPO_AUX_MAGIC}u||${readWord}(3u)!=count{return result;}
  var lo=0u;
  var hi=${readWord}(1u);
  if hi>(count-${WORLD_WPO_AUX_HEADER_WORDS}u)/${WORLD_WPO_AUX_ROW_WORDS}u{return result;}
  let rows=hi;
  loop {
    if lo>=hi {break;}
    let mid=lo+(hi-lo)/2u;
    let at=${WORLD_WPO_AUX_HEADER_WORDS}u+mid*${WORLD_WPO_AUX_ROW_WORDS}u;
    let d=${readWord}(at);
    let r=${readWord}(at+1u);
    if d<directoryBase||(d==directoryBase&&r<row){lo=mid+1u;}else{hi=mid;}
  }
  if lo>=rows{return result;}
  let at=${WORLD_WPO_AUX_HEADER_WORDS}u+lo*${WORLD_WPO_AUX_ROW_WORDS}u;
  if ${readWord}(at)!=directoryBase||${readWord}(at+1u)!=row{return result;}
  let base=${readWord}(at+2u);
  let n=${readWord}(at+3u);
  if n==0u||n>128u||primitive>=n||base<${readWord}(2u)||base>=count||
    1u+n*${WORLD_WPO_AUX_TRI_WORDS}u>count-base{return result;}
  let flags=${readWord}(base);
  if(flags&${WORLD_WPO_AUX_READY}u)==0u{return result;}
  let src=base+1u+primitive*${WORLD_WPO_AUX_TRI_WORDS}u;
  result.valid=true;
  result.hasColor=(flags&${WORLD_WPO_AUX_HAS_COLOR}u)!=0u;
  result.normal=vec3u(${readWord}(src),${readWord}(src+1u),${readWord}(src+2u));
  result.color=vec3u(${readWord}(src+3u),${readWord}(src+4u),${readWord}(src+5u));
  return result;
}
// Compact hit consumers do not retain a leaf key. Recover the same row by
// the original cached triangle index, then use the actual unrotated lane.
fn world_wpo_aux_triangle_from_index(tri:u32,primitive:u32)->WorldWpoTriangleAttrs{
  var result:WorldWpoTriangleAttrs;
  let count=${wordCount}();
  if count<${WORLD_WPO_AUX_HEADER_WORDS}u||${readWord}(0u)!=${WORLD_WPO_AUX_MAGIC}u||${readWord}(3u)!=count{return result;}
  var lo=0u;
  var hi=${readWord}(1u);
  if hi>(count-${WORLD_WPO_AUX_HEADER_WORDS}u)/${WORLD_WPO_AUX_ROW_WORDS}u{return result;}
  loop {
    if lo>=hi {break;}
    let mid=lo+(hi-lo)/2u;
    let at=${WORLD_WPO_AUX_HEADER_WORDS}u+mid*${WORLD_WPO_AUX_ROW_WORDS}u;
    let first=${readWord}(at+4u);
    if first<=tri {lo=mid+1u;}else{hi=mid;}
  }
  if lo==0u{return result;}
  let at=${WORLD_WPO_AUX_HEADER_WORDS}u+(lo-1u)*${WORLD_WPO_AUX_ROW_WORDS}u;
  let first=${readWord}(at+4u);
  if tri<first||tri-first>=${readWord}(at+3u){return result;}
  return world_wpo_aux_triangle(${readWord}(at),${readWord}(at+1u),primitive);
}
`;
}

/** Exact current world-space triangle positions, preserving original primitive
 * winding and vertex ordering. The caller uses the existing world ray with
 * no local inverse determinant side flip: the actual world-position winding
 * already includes that transform. The same function supplies post-hit
 * geometry edges. Base positions remain the CWBVH cache's original V5 source
 * positions, raw normals/colors are the original serialized V5 words.
 */
export function worldWpoVertexWgsl(group:number, uniformBinding:number, textureBinding:number, samplerBinding:number):string {
  return /* wgsl */ `
${foliageWindConsumerWgsl(group,uniformBinding,textureBinding,samplerBinding)}
fn world_wpo_oct_decode(packed:u32)->vec3f{
  let e=unpack2x16snorm(packed);
  var v=vec3f(e,1.0-abs(e.x)-abs(e.y));
  if v.z<0.0 {v=vec3f((1.0-abs(e.y))*select(-1.0,1.0,e.x>=0.0),(1.0-abs(e.x))*select(-1.0,1.0,e.y>=0.0),v.z);}
  return normalize(v);
}
struct WorldWpoInstance {
  affine0:vec4f,
  affine1:vec4f,
  affine2:vec4f,
  localMin:vec3f,
  localMax:vec3f,
  windBits:u32,
}
fn world_wpo_vertex(p:vec3f,normal:u32,color:u32,hasColor:bool,instance:WorldWpoInstance)->vec3f{
  let pivot=vec3f(instance.affine0.w,instance.affine1.w,instance.affine2.w);
  // Identical expression to hot_instance_world_position, not inverse/rest
  // roundtrip reconstruction. Transform sign, shear and nonuniform scales
  // are already represented in actual affine columns.
  let rest=instance.affine0.xyz*p.x+instance.affine1.xyz*p.y+instance.affine2.xyz*p.z+pivot;
  return rest+foliage_wind_displace(p,world_wpo_oct_decode(normal),rest,pivot,
    instance.localMin,instance.localMax,hasColor,unpack4x8unorm(color),instance.windBits,false);
}
// Conservative node test in world space, for the exact deforming branch.
// Unlike the rigid fast path it does not rely on an inverse-ray transform
// cancelling the rounded actual world-vertex transform. Transform the
// decoded outward quantized local node box, expand by the proven global
// displacement clamp, and retain an outward f32 arithmetic guard.
fn world_wpo_box_span(low:vec3f,high:vec3f,instance:WorldWpoInstance,
  rayOrigin:vec3f,rayDirection:vec3f,interval:vec2f)->vec2f{
  let c0=instance.affine0.xyz;
  let c1=instance.affine1.xyz;
  let c2=instance.affine2.xyz;
  let pivot=vec3f(instance.affine0.w,instance.affine1.w,instance.affine2.w);
  if any(low>high){return interval;}
  let a=low*0.5+high*0.5;
  let e=(high-low)*0.5;
  let center=c0*a.x+c1*a.y+c2*a.z+pivot;
  let extent=abs(c0)*e.x+abs(c1)*e.y+abs(c2)*e.z;
  let magnitude=max(abs(low),abs(high));
  let arithmetic=abs(c0)*magnitude.x+abs(c1)*magnitude.y+abs(c2)*magnitude.z+abs(pivot);
  let pad=vec3f(max(0.0,foliage_wind_uniform.domain_params.y)*1.000002)+
    max(arithmetic,vec3f(1.0))*0.000008;
  let lower=center-extent-pad;
  let upper=center+extent+pad;
  if any((bitcast<vec3u>(lower)&vec3u(0x7f800000u))==vec3u(0x7f800000u)) ||
    any((bitcast<vec3u>(upper)&vec3u(0x7f800000u))==vec3u(0x7f800000u)) {return interval;}
  var near=interval.x;
  var far=interval.y;
  for(var axis=0u;axis<3u;axis++){
    let d=rayDirection[axis];
    let o=rayOrigin[axis];
    if d==0.0{
      if o<lower[axis]||o>upper[axis]{return vec2f(1.0,0.0);}
    }else{
      let t0=(lower[axis]-o)/d;
      let t1=(upper[axis]-o)/d;
      // An overflowed slab is not proof of a miss.
      if (bitcast<u32>(t0)&0x7f800000u)==0x7f800000u ||
        (bitcast<u32>(t1)&0x7f800000u)==0x7f800000u {continue;}
      let margin=max(1.0,max(abs(t0),abs(t1)))*0.000002;
      near=max(near,min(t0,t1)-margin);
      far=min(far,max(t0,t1)+margin);
    }
  }
  return vec2f(near,far);
}
fn world_wpo_bound_pad(inverse0:vec3f,inverse1:vec3f,inverse2:vec3f)->vec3f{
  let maxDisp=max(0.0,foliage_wind_uniform.domain_params.y);
  // World->local linear projection; each value is the length of one row.
  // Apply outward rounding again at the actual decoded box interval.
  let row0=vec3f(inverse0.x,inverse1.x,inverse2.x);
  let row1=vec3f(inverse0.y,inverse1.y,inverse2.y);
  let row2=vec3f(inverse0.z,inverse1.z,inverse2.z);
  return maxDisp*vec3f(length(row0),length(row1),length(row2))*1.000002;
}
`;
}
