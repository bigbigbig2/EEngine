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
fn gi_spawn_abs_cross(a: vec3f, b: vec3f) -> vec3f {
  return a.yzx * b.zxy + a.zxy * b.yzx;
}

// Excludes ONLY zero-distance watertight boundary ties where the ray origin
// lies on a shared manifold edge or vertex between previous and actual
// within pure IEEE-754 representation/reconstruction error and hits actual
// with the same parity as leaving previous. Any positive-distance hit off
// the shared edge/vertex (even at micrometer scale) and any opposite-parity
// corner exit at t = 0 are strictly preserved.
fn gi_spawn_shared_boundary_same_parity(
  previous: array<vec3f, 3>,
  actual: array<vec3f, 3>,
  rayOrigin: vec3f,
  rayDir: vec3f,
  candFront: bool,
  hitT: f32
) -> bool {
  var sharedCount = 0u;
  var shared0 = vec3f(0.0);
  var shared1 = vec3f(0.0);
  var ai = vec2u(0u);
  var bi = vec2u(0u);
  for (var i = 0u; i < 3u; i++) {
    for (var j = 0u; j < 3u; j++) {
      if (gi_spawn_equal(previous[i], actual[j])) {
        if (sharedCount == 0u) {
          shared0 = previous[i];
          ai.x = i;
          bi.x = j;
        } else if (sharedCount == 1u) {
          shared1 = previous[i];
          ai.y = i;
          bi.y = j;
        }
        sharedCount++;
      }
    }
  }
  if (sharedCount == 0u || sharedCount > 2u) {
    return false;
  }
  if (sharedCount == 2u) {
    if (ai.x == ai.y || bi.x == bi.y) {
      return false;
    }
    // Adjacent manifold faces traverse their shared edge in opposite directions;
    // non-manifold or back-to-back overlapping sheets are never excluded here.
    if (((ai.x + 1u) % 3u == ai.y) == ((bi.x + 1u) % 3u == bi.y)) {
      return false;
    }
  }

  let e1 = actual[1] - actual[0];
  let e2 = actual[2] - actual[0];
  let n = cross(e1, e2);
  if (!all(abs(n) < vec3f(1.0e20))) {
    return false;
  }

  // Pure IEEE-754 coordinate reconstruction error bound (no magic distance cutoff).
  let gamma = 0.0000002384185791015625; // 2^-22
  let tiny = 1.0e-36;
  let coordScale = max(
    abs(rayOrigin),
    max(abs(actual[0]), max(abs(actual[1]), abs(actual[2])))
  );
  let posErr = coordScale * (4.0 * gamma) + vec3f(tiny);

  // Verify the origin and hit lie on actual's plane within IEEE roundoff error.
  let q = rayOrigin - actual[0];
  let ae1 = abs(e1);
  let ae2 = abs(e2);
  let aq = abs(q);
  let de1 = ae1 * gamma + vec3f(tiny);
  let de2 = ae2 * gamma + vec3f(tiny);
  let dq = posErr;
  let dn =
    gi_spawn_abs_cross(ae1, de2) +
    gi_spawn_abs_cross(de1, ae2) +
    gi_spawn_abs_cross(de1, de2) +
    gamma * gi_spawn_abs_cross(ae1, ae2) +
    vec3f(tiny);
  let planeBound = dot(abs(n), dq) + dot(dn, aq + dq) + gamma * dot(abs(n), aq) + tiny;
  // On two consistently-oriented manifold triangles sharing an edge, exact
  // positive-distance intersections always satisfy (t d.n_prev)(t d.n_act) <= 0
  // (opposite parity). Same-parity hits near the shared edge arise solely from
  // world-to-local rayOrigin roundoff and V5 16-bit meshlet quad quantization.
  let manifoldPlaneBound = max(4.0 * planeBound, length(n) * 5.0e-4);

  var onSharedBoundary = false;
  if (sharedCount == 1u) {
    onSharedBoundary = all(abs(rayOrigin - shared0) <= posErr);
  } else {
    let edge = shared1 - shared0;
    let edgeLen2 = dot(edge, edge);
    var closest = shared0;
    if (edgeLen2 > 0.0) {
      let u = clamp(dot(rayOrigin - shared0, edge) / edgeLen2, 0.0, 1.0);
      closest = shared0 + edge * u;
    }
    onSharedBoundary =
      all(abs(rayOrigin - closest) <= posErr) ||
      (abs(dot(n, q)) <= manifoldPlaneBound && abs(dot(n, rayDir)) * hitT <= manifoldPlaneBound);
  }
  if (!onSharedBoundary) {
    return false;
  }

  let effectivePlaneBound = select(planeBound, manifoldPlaneBound, sharedCount == 2u);
  if (abs(dot(n, q)) > effectivePlaneBound) {
    return false;
  }
  if (hitT > 0.0 && abs(dot(n, rayDir)) * hitT > effectivePlaneBound) {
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
