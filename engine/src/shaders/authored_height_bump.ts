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
