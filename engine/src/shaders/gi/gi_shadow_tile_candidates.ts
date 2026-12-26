/**
 * One ephemeral, bounded candidate set for a coherent sun workgroup. The
 * projected box encloses EVERY exact admitted ray segment. The capacity and
 * sparse-lane threshold only choose full exact per-ray traversal, never quality.
 * No publication, global queue, persistent cache or intermediate DRAM.
 */
export const SUN_TILE_QUERY_CANDIDATE_CAPACITY = 24;
export const SUN_TILE_QUERY_MIN_LANES = 8;

// Dependency on the enclosing inline shadow shader: shi_top, shi_limits.
export function giShadowTileCandidatesWgsl(wgSize: number): string {
  if (wgSize !== 64) throw new Error("Sun tile candidate contract requires 64 lanes");
  return /* wgsl */ `
const SHI_TILE_CANDIDATE_CAP:u32=${SUN_TILE_QUERY_CANDIDATE_CAPACITY}u;
const SHI_TILE_FALLBACK:u32=0xffffffffu;
var<workgroup> shi_tile_lo:array<vec4f,64>;
var<workgroup> shi_tile_hi:array<vec4f,64>;
var<workgroup> shi_tile_nodes:array<u32,${SUN_TILE_QUERY_CANDIDATE_CAPACITY}>;
var<workgroup> shi_tile_depths:array<f32,${SUN_TILE_QUERY_CANDIDATE_CAPACITY}>;
var<workgroup> shi_tile_count:u32;
var<workgroup> shi_tile_visits:u32;

fn shi_tile_basis(axis:vec3f)->mat3x3f {
  let z=normalize(axis);
  let seed=select(vec3f(0.0,1.0,0.0),vec3f(1.0,0.0,0.0),abs(z.y)>0.9);
  let x=normalize(cross(seed,z));
  let y=cross(z,x);
  return transpose(mat3x3f(x,y,z));
}
fn shi_tile_pad(p:vec3f)->f32 {
  // Much larger than the outward f32 arithmetic error of these dot products
  // (three multiplications, two additions) including the finite endpoint.
  return 2.0e-5*(abs(p.x)+abs(p.y)+abs(p.z)+1.0)+1.0e-4;
}
fn shi_tile_box_projection(lo:vec3f,hi:vec3f,basis:mat3x3f)->mat2x3f {
  // Match the existing per-ray TLAS box outward tolerance before projection.
  let pad=max(max(abs(lo),abs(hi)),vec3f(1.0))*1.0e-5+vec3f(1.0e-4);
  let a=lo-pad; let b=hi+pad;
  var mn:vec3f; var mx:vec3f;
  let axes=transpose(basis);
  for(var i=0u;i<3u;i++){
    let axis=axes[i];
    mn[i]=dot(axis,select(a,b,axis<vec3f(0.0)));
    mx[i]=dot(axis,select(b,a,axis<vec3f(0.0)));
  }
  let extra=shi_tile_pad(max(abs(a),abs(b)));
  return mat2x3f(mn-vec3f(extra),mx+vec3f(extra));
}
fn shi_tile_collect(valid:bool,origin:vec3f,dir:vec3f,tMin:f32,tMax:f32,sunDir:vec3f,lid:u32,occMask:u32)->bool {
  let basis=shi_tile_basis(sunDir);
  // Include the existing slab far epsilon and back-biased actual origin.
  let dt=max(max(abs(tMin),abs(tMax))*2.0e-6,1.0e-4);
  let a=origin+dir*(tMin-dt);
  let b=origin+dir*(tMax+dt);
  let pa=basis*a;let pb=basis*b;
  let finite=all(abs(pa)<vec3f(1.0e29))&&all(abs(pb)<vec3f(1.0e29))&&tMin<=tMax;
  let pad=max(shi_tile_pad(a),shi_tile_pad(b));
  shi_tile_lo[lid]=select(vec4f(vec3f(1.0e30),0.0),vec4f(min(pa,pb)-vec3f(pad),1.0),valid&&finite);
  shi_tile_hi[lid]=select(vec4f(vec3f(-1.0e30),0.0),vec4f(max(pa,pb)+vec3f(pad),0.0),valid&&finite);
  // Any invalid *admitted* ray forces complete per-ray fallback.
  if(valid&&!finite){shi_tile_hi[lid].w=1.0;}
  workgroupBarrier();
  for(var s=32u;s>0u;s>>=1u){
    if(lid<s){
      let a0=shi_tile_lo[lid]; let a1=shi_tile_lo[lid+s];
      let b0=shi_tile_hi[lid]; let b1=shi_tile_hi[lid+s];
      shi_tile_lo[lid]=vec4f(min(a0.xyz,a1.xyz),a0.w+a1.w);
      shi_tile_hi[lid]=vec4f(max(b0.xyz,b1.xyz),b0.w+b1.w);
    }
    workgroupBarrier();
  }
  if(lid==0u){
    shi_tile_count=SHI_TILE_FALLBACK; shi_tile_visits=0u;
    let lo=shi_tile_lo[0]; let hi=shi_tile_hi[0];
    let leaves=shi_limits.w;
    if(lo.w>=${SUN_TILE_QUERY_MIN_LANES}.0&&hi.w==0.0&&leaves>=8u&&leaves<=0x00080000u&&leaves<=arrayLength(&shi_top)/2u){
      var count=0u; var node=1u; var bitstack=0u; var left=leaves*2u-1u;
      var exact=true;
      loop{
        if(left==0u||node>=arrayLength(&shi_top)){exact=false;break;}
        left-=1u; shi_tile_visits+=1u;
        let n=shi_top[node];
        var descend=false;
        if((n.occupied&8u)!=0u&&(n.occupied&occMask)!=0u){
          if(!all(abs(n.low)<vec3f(1.0e29))||!all(abs(n.high)<vec3f(1.0e29))||any(n.low>n.high)){exact=false;break;}
          let p=shi_tile_box_projection(n.low,n.high,basis);
          if(all(p[0]<=hi.xyz)&&all(p[1]>=lo.xyz)){
            if(node>=leaves){
              if(count>=SHI_TILE_CANDIDATE_CAP){exact=false;break;}
              // Near-to-far in the sun axis is only a scheduling heuristic.
              // Each ray still computes exact interval+nearest hit.
              var at=count;
              loop{
                if(at==0u){break;}
                if(shi_tile_depths[at-1u]<=p[0].z){break;}
                shi_tile_nodes[at]=shi_tile_nodes[at-1u];
                shi_tile_depths[at]=shi_tile_depths[at-1u];at-=1u;
              }
              shi_tile_nodes[at]=node;shi_tile_depths[at]=p[0].z;count+=1u;
            }else{bitstack=(bitstack<<1u)|1u;node*=2u;descend=true;}
          }
        }
        if(!descend){
          if(bitstack==0u){break;}
          let tz=countTrailingZeros(bitstack);node=(node>>tz)^1u;bitstack=(bitstack>>tz)^1u;
        }
      }
      if(exact){shi_tile_count=count;}
    }
  }
  return workgroupUniformLoad(&shi_tile_count)!=SHI_TILE_FALLBACK;
}
`;
}
