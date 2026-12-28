/** Shared exact represented source-raster depth interval proof.
 * The original CWBVH seam owner and current Native raster front consume
 * identical arithmetic, source geometry and physical raster semantics.
 * Caller provides gi_leaf_finite and current frame/depth bindings. */
export function giRasterSourceDepthWgsl(frame="seam_raster",depth="seam_depth"):string{
 const source=/*wgsl*/`
struct SeamInterval{lo:f32,hi:f32}
const SEAM_MIN_NORMAL:f32=1.1754943508222875e-38;
fn seam_up(v:f32)->f32{
 if abs(v)<=SEAM_MIN_NORMAL{return SEAM_MIN_NORMAL;}
 if !gi_leaf_finite(v){return v;}
 let bits=bitcast<u32>(v);return bitcast<f32>(select(bits-1u,bits+1u,v>0.0));
}
fn seam_down(v:f32)->f32{return -seam_up(-v);}
fn seam_exact(v:f32)->SeamInterval{return SeamInterval(v,v);}
fn seam_add(a:SeamInterval,b:SeamInterval)->SeamInterval{return SeamInterval(seam_down(a.lo+b.lo),seam_up(a.hi+b.hi));}
fn seam_neg(a:SeamInterval)->SeamInterval{return SeamInterval(-a.hi,-a.lo);}
fn seam_sub(a:SeamInterval,b:SeamInterval)->SeamInterval{return seam_add(a,seam_neg(b));}
fn seam_mul(a:SeamInterval,b:SeamInterval)->SeamInterval{
 let p=vec4f(a.lo*b.lo,a.lo*b.hi,a.hi*b.lo,a.hi*b.hi);
 return SeamInterval(seam_down(min(min(p.x,p.y),min(p.z,p.w))),seam_up(max(max(p.x,p.y),max(p.z,p.w))));
}
fn seam_world_interval(m:array<f32,12>,p:vec3f)->array<SeamInterval,4>{
 var q:array<SeamInterval,4>;
 for(var i=0u;i<3u;i++){
  q[i]=seam_add(seam_add(seam_add(seam_mul(seam_exact(m[i]),seam_exact(p.x)),seam_mul(seam_exact(m[4u+i]),seam_exact(p.y))),seam_mul(seam_exact(m[8u+i]),seam_exact(p.z))),seam_exact(m[3u+4u*i]));
 }
 q[3]=seam_exact(1.0);return q;
}
fn seam_clip_interval(m:mat4x4f,p:array<SeamInterval,4>,dims:vec2u)->array<SeamInterval,3>{
 var q:array<SeamInterval,3>;
 for(var i=0u;i<3u;i++){
  let row=select(i,3u,i==2u);
  var sum=seam_exact(0.0);
  for(var j=0u;j<4u;j++){sum=seam_add(sum,seam_mul(seam_exact(m[j][row]),p[j]));}
  q[i]=seam_mul(sum,seam_exact(select(f32(dims[min(i,1u)]),1.0,i==2u)));
 }
 if q[2].hi>0.0{
  // Hardware fixed-point viewport vertex snap (D3D12/Vulkan 16.8 subpixel grid:
  // +-1/256 px in screen coordinates = +-1/128 in 2*px-dims homogeneous units).
  let snap=seam_up(q[2].hi*0.0078125);
  let snapPad=SeamInterval(-snap,snap);
  q[0]=seam_add(q[0],snapPad);
  q[1]=seam_add(q[1],snapPad);
 }
 return q;
}
fn seam_projected_edge(x:array<SeamInterval,3>,y:array<SeamInterval,3>,px:SeamInterval,py:SeamInterval)->SeamInterval{
 // Pixel-centered 2x2 determinant det([X_a - px*W_a, X_b - px*W_b; Y_a - py*W_a, Y_b - py*W_b])
 // avoids O(dims^2) interval blow-up when subpixel snap is present on tall triangles.
 let dxa=seam_sub(x[0],seam_mul(px,x[2]));
 let dya=seam_sub(x[1],seam_mul(py,x[2]));
 let dxb=seam_sub(y[0],seam_mul(px,y[2]));
 let dyb=seam_sub(y[1],seam_mul(py,y[2]));
 return seam_sub(seam_mul(dxa,dyb),seam_mul(dxb,dya));
}
// Prove the actual raster depth against the same retained source triangle,
// not the independently reconstructed query point. q are homogeneous
// perspective weights up to a common factor; projected depth is sum(q*Z)/sum(q*W).
// Cross multiplication avoids reciprocal and uses outward operation bounds.
fn seam_source_depth_proved(points:array<vec3f,3>,m:array<f32,12>,pixel:vec2u)->bool{
 let dims=seam_raster.dims.xy;
 if any(pixel>=dims)||any(dims>vec2u(65535u)){return false;}
 let z=textureLoad(seam_depth,vec2i(pixel),0);if !(z>0.0&&z<=1.0){return false;}
 var c:array<array<SeamInterval,3>,3>;var cz:array<SeamInterval,3>;
 for(var k=0u;k<3u;k++){
  let w=seam_world_interval(m,points[k]);c[k]=seam_clip_interval(seam_raster.vp,w,dims);
  if !(c[k][2].lo>0.0){return false;} // no uncertified near-plane sign
  var sum=seam_exact(0.0);for(var j=0u;j<4u;j++){sum=seam_add(sum,seam_mul(seam_exact(seam_raster.vp[j][2]),w[j]));}cz[k]=sum;
 }
 let px=seam_exact(f32(i32(pixel.x)*2+1-i32(dims.x)));let py=seam_exact(f32(i32(dims.y)-i32(pixel.y)*2-1));
 var q:array<SeamInterval,3>;q[0]=seam_projected_edge(c[1],c[2],px,py);q[1]=seam_projected_edge(c[2],c[0],px,py);q[2]=seam_projected_edge(c[0],c[1],px,py);
 var numerator=seam_exact(0.0);var denominator=seam_exact(0.0);
 for(var k=0u;k<3u;k++){numerator=seam_add(numerator,seam_mul(q[k],cz[k]));denominator=seam_add(denominator,seam_mul(q[k],c[k][2]));}
 let positive=denominator.lo>0.0;
 let negative=denominator.hi<0.0;
 if !positive&&!negative{
  // Grazing foreshortened triangles (< 0.25 px wide) can straddle 0 in denominator
  // under 16.8 subpixel snap while every vertex depth [z_min, z_max] brackets z.
  var zLo=1.0e20;var zHi=-1.0e20;
  for(var k=0u;k<3u;k++){
   zLo=min(zLo,seam_down(cz[k].lo/c[k][2].hi));
   zHi=max(zHi,seam_up(cz[k].hi/c[k][2].lo));
  }
  for(var k=0u;k<3u;k++){if q[k].hi<0.0&&q[k].lo<0.0{}}
  let canAllPos=q[0].hi>=0.0&&q[1].hi>=0.0&&q[2].hi>=0.0;
  let canAllNeg=q[0].lo<=0.0&&q[1].lo<=0.0&&q[2].lo<=0.0;
  if !canAllPos&&!canAllNeg{return false;}
  let zPad=max(1.0e-7,z*0.000030517578125);
  return z>=zLo-zPad&&z<=zHi+zPad;
 }
 for(var k=0u;k<3u;k++){if (positive&&q[k].hi<0.0)||(!positive&&q[k].lo>0.0){return false;}}
 let zPad=max(1.1920928955078125e-7,z*0.000003814697265625);
 let measured=SeamInterval(seam_down(z-zPad),seam_up(z+zPad));
 let residual=seam_sub(numerator,seam_mul(measured,denominator));
 return gi_leaf_finite(residual.lo)&&gi_leaf_finite(residual.hi)&&residual.lo<=0.0&&residual.hi>=0.0;
}
`;
 return source.replaceAll("seam_raster",frame).replaceAll("seam_depth",depth);
}
