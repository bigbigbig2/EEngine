/** Conditional current-frame phase-free incident publication. Every positive
 * directional contributor is linked; a finite arena overflow leaves that cell
 * unresolved rather than truncating its source domain. Shared environment
 * records are published once per real 4x4x4 producer group. */
export const FOG_INCIDENT_CELL_WORDS=16;
export const FOG_INCIDENT_GROUP_WORDS=136;
export const FOG_INCIDENT_EVENT_WORDS=12;
export function fogIncidentLayout(dims:readonly[number,number,number],maxBytes:number) {
  const cells=dims[0]*dims[1]*dims[2];
  const groups=Math.ceil(dims[0]/4)*Math.ceil(dims[1]/4)*Math.ceil(dims[2]/4);
  const cellBase=8,groupBase=cellBase+cells*FOG_INCIDENT_CELL_WORDS;
  const eventBase=groupBase+groups*FOG_INCIDENT_GROUP_WORDS;
  const cap=Math.max(0,Math.floor((maxBytes/4-eventBase)/FOG_INCIDENT_EVENT_WORDS));
  return {cells,groups,cellBase,groupBase,eventBase,cap,bytes:(eventBase+cap*FOG_INCIDENT_EVENT_WORDS)*4,
    header:new Uint32Array([0,cap,cellBase,groupBase,eventBase,cells,groups,0])};
}
export const FOG_INCIDENT_INDEX_WGSL=/* wgsl */ `
const FOG_INCIDENT_NONE:u32=0xffffffffu;
fn fog_inc_cell_id(p:vec3u,dims:vec3u)->u32{return p.x+dims.x*(p.y+dims.y*p.z);}
fn fog_inc_group_id(p:vec3u,dims:vec3u)->u32{return fog_inc_cell_id(p/4u,(dims+3u)/4u);}
`;
export const FOG_INCIDENT_WRITE_WGSL=/* wgsl */ `
${FOG_INCIDENT_INDEX_WGSL}
// Only allocation is contended. Every cell, group lane and allocated event has
// a unique producer, and alpha replay occurs after its source pass.
struct FogIncidentArena {append:atomic<u32>,words:array<u32>}
@group(0) @binding(16) var<storage,read_write> fog_incident:FogIncidentArena;
fn fog_inc_store(i:u32,v:u32){fog_incident.words[i-1u]=v;}
fn fog_inc_load(i:u32)->u32{return fog_incident.words[i-1u];}
fn fog_inc_vec(i:u32,v:vec3f){let b=bitcast<vec3u>(v);fog_inc_store(i,b.x);fog_inc_store(i+1u,b.y);fog_inc_store(i+2u,b.z);}
fn fog_inc_event(head:ptr<function,u32>,valid:ptr<function,bool>,coeff:vec3f,dir:vec3f,g:f32,exponent:f32,kind:u32) {
  if !any(coeff>vec3f(0.0)){return;}
  let slot=atomicAdd(&fog_incident.append,1u);
  if slot>=fog_inc_load(1){*valid=false;return;}
  let o=fog_inc_load(4)+slot*12u;
  fog_inc_vec(o,coeff);fog_inc_store(o+3u,*head);fog_inc_vec(o+4u,dir);
  fog_inc_store(o+7u,bitcast<u32>(g));fog_inc_store(o+8u,bitcast<u32>(exponent));fog_inc_store(o+9u,kind);
  *head=slot;
}
fn fog_inc_cell_store(p:vec3u,dims:vec3u,head:u32,valid:bool,isotropic:vec3f,env_coeff:vec3f,g:f32,sky_coeff:vec3f,env:bool,sky:bool,extinction:vec3f,densityValid:bool,alphaPending:bool){
  let o=fog_inc_load(2)+fog_inc_cell_id(p,dims)*16u;
  fog_inc_store(o,head);fog_inc_vec(o+2u,isotropic);fog_inc_vec(o+5u,env_coeff);
  fog_inc_store(o+8u,bitcast<u32>(g));fog_inc_vec(o+9u,sky_coeff);
  // Bit 16 is current density publication, independent of light/alpha eligibility.
  // Cleared cells behind current camera occlusion retain 0, never known vacuum.
  fog_inc_vec(o+12u,extinction);fog_inc_store(o+1u,select(0u,16u,densityValid)|u32(valid&&!alphaPending)|select(0u,2u,env)|select(0u,4u,sky)|select(0u,8u,valid));
}
fn fog_inc_group_store(group:u32,i:u32,v:vec4f){
  let o=fog_inc_load(3)+group*136u+i*4u;let b=bitcast<vec4u>(v);
  fog_inc_store(o,b.x);fog_inc_store(o+1u,b.y);fog_inc_store(o+2u,b.z);fog_inc_store(o+3u,b.w);
}
`;

/** Source-space evaluator uses the identical real Fibonacci directions and
 * the actual nonlinear normalized wall/sky mixture of injection. */
export const FOG_INCIDENT_READ_WGSL=/* wgsl */ `
${FOG_INCIDENT_INDEX_WGSL}
const FOG_ENV_FIB_DIRS = array<vec3f, 24>(
  vec3f( 0.000233,  0.958333,  0.285652),
  vec3f(-0.327311,  0.875000, -0.356711),
  vec3f( 0.608657,  0.791667,  0.052917),
  vec3f(-0.559835,  0.708333,  0.429940),
  vec3f( 0.135344,  0.625000, -0.768802),
  vec3f( 0.451748,  0.541667,  0.708887),
  vec3f(-0.858496,  0.458333, -0.230032),
  vec3f( 0.822338,  0.375000, -0.427942),
  vec3f(-0.327391,  0.291667,  0.898747),
  vec3f(-0.373921,  0.208333, -0.903759),
  vec3f( 0.898973,  0.125000,  0.419789),
  vec3f(-0.953092,  0.041667,  0.299801),
  vec3f( 0.500268, -0.041667, -0.864868),
  vec3f( 0.213825, -0.125000,  0.968842),
  vec3f(-0.800570, -0.208333, -0.561858),
  vec3f( 0.948488, -0.291667, -0.123696),
  vec3f(-0.596841, -0.375000,  0.709335),
  vec3f(-0.037446, -0.458333, -0.887991),
  vec3f( 0.593423, -0.541667,  0.595354),
  vec3f(-0.779821, -0.625000, -0.035423),
  vec3f( 0.541593, -0.708333, -0.452704),
  vec3f(-0.080975, -0.791667,  0.605563),
  vec3f(-0.276822, -0.875000, -0.397171),
  vec3f( 0.278738, -0.958333,  0.062468)
);

fn fog_inc_read3(i:u32)->vec3f{return bitcast<vec3f>(vec3u(fog_incident[i],fog_incident[i+1u],fog_incident[i+2u]));}
fn fog_inc_read4(i:u32)->vec4f{return bitcast<vec4f>(vec4u(fog_incident[i],fog_incident[i+1u],fog_incident[i+2u],fog_incident[i+3u]));}
fn fog_inc_eval(p:vec3u,dims:vec3u,v:vec3f,fog:FogParameters,env:PhysicalEnvironmentParameters,trans_lut:texture_2d<f32>,sky_view_lut:texture_2d<f32>,lut_sampler:sampler)->vec4f {
  let o=fog_incident[2]+fog_inc_cell_id(p,dims)*16u;let flag=fog_incident[o+1u];
  if (flag&1u)==0u{return vec4f(0.0);}
  var result=fog_inc_read3(o+2u);var head=fog_incident[o];
  for(var iter=0u;head!=FOG_INCIDENT_NONE&&iter<fog_incident[1];iter++){
    if head>=fog_incident[1]{return vec4f(0.0);}
    let e=fog_incident[4]+head*12u;let g=bitcast<f32>(fog_incident[e+7u]);let cosTheta=dot(v,fog_inc_read3(e+4u));
    let expn=bitcast<f32>(fog_incident[e+8u]);let kind=fog_incident[e+9u];
    if kind==2u {
      let cam=fog.camera_world_and_near.xyz;let planet=atmosphere_world_to_planet_radius(vec3f(cam.x,max(cam.y,0.0),cam.z),env.world_to_unit,env.bottom_radius);
      let sky_dir=normalize(vec3f(v.x,max(v.y,0.004),v.z));
      let horizon=atmosphere_sky_radiance_lut(planet,sky_dir,env,trans_lut,sky_view_lut,lut_sampler)*env.sky_luminance_scale;
      result+=fog_inc_read3(e)*horizon;
    }else{
      let phase=select(fog_hg_phase(g,cosTheta),fog_solar_phase(cosTheta,g,expn,false),kind==1u);result+=fog_inc_read3(e)*phase;
    }
    head=fog_incident[e+3u];
  }
  if head!=FOG_INCIDENT_NONE{return vec4f(0.0);}
  let group=fog_incident[3]+fog_inc_group_id(p,dims)*136u;let g=bitcast<f32>(fog_incident[o+8u]);
  if (flag&2u)!=0u {
    var total=0.0;var sky=0.0;var wall=0.0;var r=vec3f(0.0);
    for(var k=0u;k<24u;k++){
      let q=fog_inc_read4(group+k*4u);let w=fog_hg_phase(clamp(g*.90,-.68,.68),dot(v,FOG_ENV_FIB_DIRS[k]));total+=w;
      if q.w>0.5 {sky+=w;}else if q.w>-.5 {wall+=w;r+=q.rgb*w;}
    }
    let solid=clamp(1.0-sky/max(total,1e-5),0.0,1.0);
    if wall>1e-5 {result+=fog_inc_read3(o+5u)*(r/wall)*solid;}
  }
  if (flag&4u)!=0u {
    let base=group+96u;let g1=clamp(g*.5,-.75,.75);let g2=g1*g1;
    let l0=fog_inc_read3(base)*.28209479;
    let l1=(fog_inc_read3(base+4u)*v.y+fog_inc_read3(base+8u)*v.z+fog_inc_read3(base+12u)*v.x)*(.48860251*g1);
    let l2=(fog_inc_read3(base+16u)*(1.09254843*v.x*v.y)+fog_inc_read3(base+20u)*(1.09254843*v.y*v.z)+fog_inc_read3(base+24u)*(.31539157*(3.0*v.z*v.z-1.0))+fog_inc_read3(base+28u)*(1.09254843*v.x*v.z)+fog_inc_read3(base+32u)*(.54627422*(v.x*v.x-v.y*v.y)))*g2;
    result+=fog_inc_read3(o+9u)*max(l0+l1+l2,vec3f(0.0));
  }
  return vec4f(max(result,vec3f(0.0)),1.0);
}
`;
