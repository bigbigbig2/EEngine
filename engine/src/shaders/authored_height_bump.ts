/** Private authored height normal. Cycles' finite-footprint surface-gradient
 * equation (Apache-2.0 reference: Blender intern/cycles/kernel/svm/displace.h).
 * This is only the normal evaluator, not a height sampler or ray-footprint
 * producer. Callers must supply the actual surface derivatives and three
 * linear scalar height values at the corresponding filtered UV positions.
 * A baked normal, pixel-independent UV step or unrelated ray is not eligible.
 */
export const AUTHORED_HEIGHT_BUMP_WGSL = /* wgsl */ `
fn ee_authored_height_normal(n: vec3f, dpdx: vec3f, dpdy: vec3f,
    heights: vec3f, strength: f32, distance: f32, filter_width: f32) -> vec3f {
  let rx = cross(dpdy, n);
  let ry = cross(n, dpdx);
  let det = dot(dpdx, rx);
  let gradient = (heights.y - heights.x) * rx + (heights.z - heights.x) * ry;
  let perturbed = (filter_width * abs(det)) * n - (distance * sign(det)) * gradient;
  let len2 = dot(perturbed, perturbed);
  if (!(len2 > 0.0)) { return n; }
  let w = max(strength, 0.0);
  let blended = w * (perturbed * inverseSqrt(len2)) + (1.0 - w) * n;
  let blend2 = dot(blended, blended);
  if (!(blend2 > 0.0)) { return n; }
  return blended * inverseSqrt(blend2);
}
`;

/** Cycles source-qualified glossy normal correction (Apache-2.0,
 * Blender 02f0899d78e3 kernel/closure/bsdf_util.h). Authenticated source
 * materials have use_bump_map_correction=true; callers supply real oriented
 * geometric normal and actual outgoing primary ray, never a guessed camera.
 * Solve 2*dot(N',I)*N'.z-I.z=t in the geometric-normal tangent plane. */
export const AUTHORED_SPECULAR_NORMAL_WGSL=/* wgsl */ `
fn ee_authored_valid_specular_normal(ng:vec3f,wi:vec3f,n:vec3f)->vec3f{
  let iz=dot(wi,ng);let reflectionZMin=min(0.9*iz,0.01);
  let reflected=2.0*dot(n,wi)*n-wi;
  if dot(ng,reflected)>=reflectionZMin{return n;}
  let tang=n-dot(n,ng)*ng;let l2=dot(tang,tang);
  let x=select(n,tang*inverseSqrt(max(l2,1e-30)),l2>0.0);
  let ix=dot(wi,x);let a=ix*ix+iz*iz;
  if !(a>0.0){return n;}
  let b=2.0*(a+iz*reflectionZMin);let c=(reflectionZMin+iz)*(reflectionZMin+iz);
  let radical=sqrt(max(0.0,b*b-4.0*a*c));
  let z2=0.25*select(b-radical,b+radical,ix<0.0)/a;
  return sqrt(max(0.0,1.0-z2))*x+sqrt(max(0.0,z2))*ng;
}
`;

type V3 = readonly [number, number, number];
const cross = (a:V3,b:V3):V3 => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot = (a:V3,b:V3):number => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const scale = (a:V3,s:number):V3 => [a[0]*s,a[1]*s,a[2]*s];
const add = (a:V3,b:V3):V3 => [a[0]+b[0],a[1]+b[1],a[2]+b[2]];
const normalize = (a:V3):V3|null => {const l2=dot(a,a);return l2>0?scale(a,1/Math.sqrt(l2)):null;};

/** CPU mirror for local differential tests. Signed distance encodes invert. */
export function authoredHeightNormal(n:V3,dPdx:V3,dPdy:V3,heights:V3,
    strength:number,distance:number,filterWidth:number):V3 {
  const rx=cross(dPdy,n),ry=cross(n,dPdx),det=dot(dPdx,rx);
  const gradient=add(scale(rx,heights[1]-heights[0]),scale(ry,heights[2]-heights[0]));
  const perturbed=normalize(add(scale(n,filterWidth*Math.abs(det)),scale(gradient,-distance*Math.sign(det))));
  if(!perturbed)return n;
  const w=Math.max(strength,0);
  return normalize(add(scale(perturbed,w),scale(n,1-w)))??n;
}

/** CPU mirror of source-qualified geometric reflection normal correction. */
export function authoredSpecularNormal(ng:V3,wi:V3,n:V3):V3 {
  const iz=dot(wi,ng),target=Math.min(.9*iz,.01),r=add(scale(n,2*dot(n,wi)),scale(wi,-1));
  if(dot(ng,r)>=target)return n;
  const x=normalize(add(n,scale(ng,-dot(n,ng))))??n,ix=dot(wi,x),a=ix*ix+iz*iz;
  if(!(a>0))return n;
  const b=2*(a+iz*target),c=(target+iz)**2,rad=Math.sqrt(Math.max(0,b*b-4*a*c)),z2=.25*(ix<0?b+rad:b-rad)/a;
  return add(scale(x,Math.sqrt(Math.max(0,1-z2))),scale(ng,Math.sqrt(Math.max(0,z2))));
}
