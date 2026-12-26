/** Exact represented source-plane equivalence for direction-changing solid
 * interface spawns. No epsilon or instance-wide exclusion. Only shared
 * oriented adjacent triangles are tested. Exact dyadic integer predicates
 * cover all finite input coordinates representable in common signed 31-bit
 * scale per axis; unsupported scale remains explicit unknown. */
export const GI_SPAWN_PLANE_WGSL=/* wgsl */`
struct GiSpawnFixed{v:vec4i,valid:bool}
struct GiSpawnSigned{mag:u32,negative:bool}
fn gi_spawn_fixed(v:vec4f)->GiSpawnFixed{
 if !all(abs(v)<=vec4f(3.402823466e38)){return GiSpawnFixed(vec4i(0),false);}
 if all(bitcast<vec4u>(v)==vec4u(bitcast<u32>(v.x))){return GiSpawnFixed(vec4i(0),true);}
 var m:array<u32,4>;var ex:array<i32,4>;var minEx=1000;
 for(var i=0u;i<4u;i++){
  let b=bitcast<u32>(v[i]);let e=(b>>23u)&255u;if e==255u{return GiSpawnFixed(vec4i(0),false);}
  var sig=(b&0x7fffffu)|select(0u,0x800000u,e!=0u);var power=select(-149,i32(e)-150,e!=0u);
  if sig!=0u{let zeros=countTrailingZeros(sig);sig>>=zeros;power+=i32(zeros);minEx=min(minEx,power);}
  m[i]=sig;ex[i]=power;
 }
 var q=vec4i(0);
 for(var i=0u;i<4u;i++){
  if m[i]==0u{continue;}let sh=ex[i]-minEx;if sh<0||sh>=31{return GiSpawnFixed(vec4i(0),false);}
  if m[i]>(0x7fffffffu>>u32(sh)){return GiSpawnFixed(vec4i(0),false);}
  let n=i32(m[i]<<u32(sh));q[i]=select(n,-n,(bitcast<u32>(v[i])&0x80000000u)!=0u);
 }return GiSpawnFixed(q,true);
}
fn gi_spawn_diff(a:i32,b:i32)->GiSpawnSigned{
 let neg=a<b;let x=bitcast<u32>(a);let y=bitcast<u32>(b);return GiSpawnSigned(select(x-y,y-x,neg),neg);
}
// Exact unsigned 32x32->64 and 32x32x32->96 via 16-bit limbs.
fn gi_spawn_mul32(a:u32,b:u32)->vec2u{
 let a0=a&65535u;let a1=a>>16u;let b0=b&65535u;let b1=b>>16u;
 let w0=a0*b0;let t=a1*b0+(w0>>16u);let w2=t>>16u;let w1=a0*b1+(t&65535u);
 return vec2u((w1<<16u)|(w0&65535u),a1*b1+w2+(w1>>16u));
}
fn gi_spawn_mul3(a:u32,b:u32,c:u32)->vec4u{
 let ab=gi_spawn_mul32(a,b);let lo=gi_spawn_mul32(ab.x,c);let hi=gi_spawn_mul32(ab.y,c);let mid=lo.y+hi.x;
 return vec4u(lo.x,mid,hi.y+u32(mid<lo.y),0u);
}
fn gi_spawn_add128(a:vec4u,b:vec4u)->vec4u{
 var r=vec4u(0);var carry=0u;
 for(var i=0u;i<4u;i++){let s=a[i]+b[i];let t=s+carry;carry=u32(s<a[i]||t<s);r[i]=t;}return r;
}
fn gi_spawn_compare128(a:vec4u,b:vec4u)->i32{
 for(var i=4u;i>0u;i--){let k=i-1u;if a[k]>b[k]{return 1;}if a[k]<b[k]{return -1;}}return 0;
}
fn gi_spawn_coord_vec(x:vec4i,y:vec4i,z:vec4i,k:u32)->array<GiSpawnSigned,3>{return array<GiSpawnSigned,3>(gi_spawn_diff(x[k],x[0]),gi_spawn_diff(y[k],y[0]),gi_spawn_diff(z[k],z[0]));}
fn gi_spawn_det3(a:array<GiSpawnSigned,3>,b:array<GiSpawnSigned,3>,c:array<GiSpawnSigned,3>)->i32{
 let perm=array<vec3u,6>(vec3u(0,1,2),vec3u(1,2,0),vec3u(2,0,1),vec3u(0,2,1),vec3u(1,0,2),vec3u(2,1,0));
 var positive=vec4u(0);var negative=vec4u(0);
 for(var i=0u;i<6u;i++){
  let q=perm[i];let x=a[q.x];let y=b[q.y];let z=c[q.z];let neg=((x.negative!=y.negative)!=z.negative)!=(i>=3u);
  let p=gi_spawn_mul3(x.mag,y.mag,z.mag);if neg{negative=gi_spawn_add128(negative,p);}else{positive=gi_spawn_add128(positive,p);}
 }return gi_spawn_compare128(positive,negative);
}
fn gi_spawn_det2(a:array<GiSpawnSigned,3>,b:array<GiSpawnSigned,3>,x:u32,y:u32)->i32{
 let p=gi_spawn_mul32(a[x].mag,b[y].mag);let q=gi_spawn_mul32(a[y].mag,b[x].mag);
 var positive=vec4u(0);var negative=vec4u(0);
 if a[x].negative!=b[y].negative{negative=vec4u(p,0u,0u);}else{positive=vec4u(p,0u,0u);}
 if a[y].negative!=b[x].negative{positive=gi_spawn_add128(positive,vec4u(q,0u,0u));}else{negative=gi_spawn_add128(negative,vec4u(q,0u,0u));}
 return gi_spawn_compare128(positive,negative);
}
fn gi_spawn_equal(a:vec3f,b:vec3f)->bool{
 let x=bitcast<vec3u>(a);let y=bitcast<vec3u>(b);let signedZero=((x|y)&vec3u(0x7fffffffu))==vec3u(0);
 return all(select(x==y,vec3<bool>(true),signedZero));
}
// 0 = distinct boundary, 1 = proven same oriented plane, 2 = unresolved.
fn gi_spawn_plane_relation(a:array<vec3f,3>,b:array<vec3f,3>)->u32{
 var ai=vec2u(0);var bi=vec2u(0);var sharedCount=0u;
 for(var i=0u;i<3u;i++){
  var matches=0u;var found=0u;
  for(var j=0u;j<3u;j++){if gi_spawn_equal(a[i],b[j]){matches++;found=j;}}
  if matches>1u{return 2u;}
  if matches==1u{if sharedCount<2u{ai[sharedCount]=i;bi[sharedCount]=found;}sharedCount++;}
 }
 if sharedCount!=2u{return select(0u,2u,sharedCount>2u);}
 if ai.x==ai.y||bi.x==bi.y{return 2u;}
 // Adjacent manifold triangles of the same oriented surface have opposite
 // traversal of the shared edge. Distinct winding is never silently removed.
 if ((ai.x+1u)%3u==ai.y)==((bi.x+1u)%3u==bi.y){return 0u;}
 let p=a[3u-ai.x-ai.y];let q=b[3u-bi.x-bi.y];let s=a[ai.x];let t=a[ai.y];
 let x=gi_spawn_fixed(vec4f(s.x,t.x,p.x,q.x));let y=gi_spawn_fixed(vec4f(s.y,t.y,p.y,q.y));let z=gi_spawn_fixed(vec4f(s.z,t.z,p.z,q.z));
 if !x.valid||!y.valid||!z.valid{return 2u;}
 let e=gi_spawn_coord_vec(x.v,y.v,z.v,1u);let old=gi_spawn_coord_vec(x.v,y.v,z.v,2u);let next=gi_spawn_coord_vec(x.v,y.v,z.v,3u);
 if gi_spawn_det3(e,old,next)!=0{return 0u;}
 // Same plane alone is insufficient: opposite sides of the actual shared
 // edge prove adjacency rather than overlapping/back-to-back surfaces.
 for(var axis=0u;axis<3u;axis++){
  let u=axis;let v=(axis+1u)%3u;let d0=gi_spawn_det2(e,old,u,v);let d1=gi_spawn_det2(e,next,u,v);
  if d0!=0&&d1!=0{return select(0u,1u,d0!=d1);}
 }
 return 2u;
}
fn gi_spawn_shares_vertex(a: array<vec3f, 3>, b: array<vec3f, 3>) -> bool {
  for (var i = 0u; i < 3u; i++) {
    for (var j = 0u; j < 3u; j++) {
      if (gi_spawn_equal(a[i], b[j])) {
        return true;
      }
    }
  }
  return false;
}

// Excludes zero-distance watertight boundary ties at a shared manifold corner
// or edge where a ray leaving the prior face inward re-hits an adjacent face
// with entering orientation (or leaving outward re-hits with exiting
// orientation). Opposite-parity crossings (such as an exact corner exit at
// t = 0) are always preserved.
fn gi_spawn_corner_same_parity(
  previous: array<vec3f, 3>,
  actual: array<vec3f, 3>,
  rayDir: vec3f,
  candFront: bool,
  hitT: f32
) -> bool {
  if (!(hitT <= 1.0e-5) || !gi_spawn_shares_vertex(previous, actual)) {
    return false;
  }
  let prevNormal = cross(previous[1] - previous[0], previous[2] - previous[0]);
  let prevDot = dot(prevNormal, rayDir);
  if (prevDot == 0.0) {
    return false;
  }
  let prevEntered = prevDot < 0.0;
  return prevEntered == candFront;
}
`;
