/**
 * Conservative same-command optical invalidation. Dirty source bounds are rounded outward by
 * giPackDirtyBoxes. Finite ray segments use an inclusive slab test, not inverse-direction NaNs.
 */
export function giTransportDirtyWgsl(boxes:string):string {
  return /* wgsl */ `
fn gi_transport_dirty_segment(p:vec3f,d:vec3f,tMax:f32,lo:vec3f,hi:vec3f)->bool {
  var t0=0.0; var t1=tMax;
  for(var a=0u;a<3u;a++) {
    if d[a]==0.0 {
      if p[a]<lo[a] || p[a]>hi[a] { return false; }
    } else {
      let x=(lo[a]-p[a])/d[a]; let y=(hi[a]-p[a])/d[a];
      t0=max(t0,min(x,y)); t1=min(t1,max(x,y));
      if t0>t1 { return false; }
    }
  }
  return true;
}
fn gi_transport_dirty_bounds(index:u32)->mat3x3f {
  let o=8324u+index*8u;
  return mat3x3f(vec3f(bitcast<f32>(${boxes}[o]),bitcast<f32>(${boxes}[o+1u]),bitcast<f32>(${boxes}[o+2u])),
    vec3f(bitcast<f32>(${boxes}[o+4u]),bitcast<f32>(${boxes}[o+5u]),bitcast<f32>(${boxes}[o+6u])),
    vec3f(bitcast<f32>(${boxes}[o+3u]),bitcast<f32>(${boxes}[o+7u]),0.0));
}
// Geometry source bits = static transform/material or dynamic transport-only. Actual sun
// query reach is 512 m in CWBVH and 10,000 m in the legacy SDF route. 0.25 m covers the largest legacy bias (0.22) and exact footprint;
// it enlarges invalidation only, never changes visibility or radiance.
// A caster anywhere inside this finite disk cone can alter visibility.
// Radius is grown by the actual maximum axial distance of the dirty AABB,
// not a fixed scene-length pad: far lateral blockers are retained.
fn gi_transport_dirty_sun_disk(p:vec3f,sun:vec3f,tanHalf:f32,count:u32)->bool {
 if count==0u||(${boxes}[3u]&131u)==0u{return false;}
 for(var k=0u;k<count;k++){
   let b=gi_transport_dirty_bounds(k);
   let c=(b[0]+b[1])*.5;let e=(b[1]-b[0])*.5;
   let maxAxial=dot(c-p,sun)+dot(e,abs(sun));
   let pad=.25+max(maxAxial+.25,0.0)*tanHalf;
   if (u32(b[2].x+.5)&131u)!=0u&&gi_transport_dirty_segment(p,sun,select(10000.0,3.402823466e38,tanHalf>0.0),b[0]-vec3f(pad),b[1]+vec3f(pad)){return true;}
 }
 return false;
}
fn gi_transport_dirty_sun(p:vec3f,sun:vec3f,count:u32)->bool {
  if count==0u || (${boxes}[3u]&131u)==0u { return false; }
  for(var k=0u;k<count;k++) {
    let b=gi_transport_dirty_bounds(k);
    if (u32(b[2].x+0.5)&131u)!=0u &&
      gi_transport_dirty_segment(p,sun,10000.0,b[0]-vec3f(0.25),b[1]+vec3f(0.25)) { return true; }
  }
  return false;
}
fn gi_transport_dirty_receiver(p:vec3f,sun:vec3f,count:u32)->bool {
  if count==0u { return false; }
  // Existing exact dirty page hash prevents scanning unrelated local supports per receiver.
  let page=vec3i(floor(p*(1.0/3.5)));
  var h=(bitcast<u32>(page.x)*73856093u)^(bitcast<u32>(page.y)*19349663u)^(bitcast<u32>(page.z)*83492791u);
  h=(h^(h>>16u))*0x7feb352du;h=(h^(h>>15u))*0x846ca68bu;h=h^(h>>16u);
  let bk=h&4095u;
  if (${boxes}[4u+(bk>>5u)]&(1u<<(bk&31u)))!=0u {
    let bucketWord=${boxes}[132u+bk];let scanAll=(bucketWord&32u)!=0u;
    let n=select(bucketWord>>8u,count,scanAll);let base=${boxes}[4228u+bk];
    for(var k=0u;k<n;k++) {
      let b=gi_transport_dirty_bounds(select(${boxes}[base+k],k,scanAll));
      let r=b[2].y;let delta=p-clamp(p,b[0],b[1]);
      if dot(delta,delta)<=r*r { return true; }
    }
  }
  return gi_transport_dirty_sun(p,sun,count)||gi_transport_dirty_local(p,count);
}
// Previous directional history represents a whole angular cell, not its center ray.
fn gi_transport_dirty_cone(p:vec3f,d:vec3f,cosHalf:f32,count:u32,pad:f32)->bool {
  if count==0u { return false; }
  let sinHalf=sqrt(max(1.0-cosHalf*cosHalf,0.0));
  for(var k=0u;k<count;k++) {
    let b=gi_transport_dirty_bounds(k);
    let center=(b[0]+b[1])*0.5;
    let radius=length((b[1]-b[0])*0.5)+b[2].y+pad;
    let v=center-p;let dist=length(v);
    if dist<=radius { return true; }
    let sinRadius=clamp(radius/dist,0.0,1.0);
    let cosRadius=sqrt(max(1.0-sinRadius*sinRadius,0.0));
    if cosHalf<0.0 && cosRadius<=-cosHalf { return true; }
    let limit=cosHalf*cosRadius-sinHalf*sinRadius;
    if dot(d,v/dist)>=limit { return true; }
  }
  return false;
}
// For every actual shadow-casting source, test the whole source-to-receiver segment
// against dirty geometry expanded by the true emitter extent and existing origin bias.
// Unbounded lights do not require invalidating unrelated receivers; only actual possible
// shadow segments. Packed-all-overflow is conservative and never drops source support.
// Conservative support of all actual receiver positions in a certified footprint ball.
fn gi_transport_dirty_receiver_support(p:vec3f,pad:f32,sun:vec3f,count:u32)->bool {
  if count==0u { return false; }
  for(var k=0u;k<count;k++){
    let b=gi_transport_dirty_bounds(k);let r=b[2].y+pad;
    let delta=p-clamp(p,b[0],b[1]);
    if dot(delta,delta)<=r*r { return true; }
    if (u32(b[2].x+0.5)&131u)!=0u &&
      gi_transport_dirty_segment(p,sun,10000.0,b[0]-vec3f(0.25+pad),b[1]+vec3f(0.25+pad)) { return true; }
  }
  return gi_transport_dirty_local_support(p,pad,count);
}
fn gi_transport_dirty_local(p:vec3f,count:u32)->bool {
  return gi_transport_dirty_local_support(p,0.0,count);
}
fn gi_transport_dirty_local_support(p:vec3f,pad:f32,count:u32)->bool {
  if count==0u { return false; }
  let n=${boxes}[1u]>>16u;
  if n==65535u { return true; }
  if n==0u || (${boxes}[3u]&131u)==0u { return false; }
  let base=8324u+count*8u;
  for(var j=0u;j<n;j++) {
    let o=base+j*8u;
    let c=vec3f(bitcast<f32>(${boxes}[o]),bitcast<f32>(${boxes}[o+1u]),bitcast<f32>(${boxes}[o+2u]));
    let radius=bitcast<f32>(${boxes}[o+3u]);
    let reach=bitcast<f32>(${boxes}[o+4u]);
    let d=c-p;
    if length(d)>reach+0.25+pad { continue; }
    if gi_transport_dirty_path(p,d,1.0,count,radius+0.25+pad) { return true; }
  }
  return false;
}
fn gi_transport_dirty_path(p:vec3f,d:vec3f,tMax:f32,count:u32,pad:f32)->bool {
  if count==0u || (${boxes}[3u]&131u)==0u { return false; }
  for(var k=0u;k<count;k++) {
    let b=gi_transport_dirty_bounds(k);
    if (u32(b[2].x+0.5)&131u)!=0u &&
      gi_transport_dirty_segment(p,d,tMax,b[0]-vec3f(pad),b[1]+vec3f(pad)) { return true; }
  }
  return false;
}
`;
}
