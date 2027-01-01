import { RAY_MATERIAL_INPUT, RAY_MATERIAL_INPUT_NAMES } from "../native/native_ray_material_context.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_RAY_WGSL,GI_SELECTED_EVENT_HEADER_WORDS,giCompactFactArenaWgsl } from "./gi_scene_query.js";
import { giProgramNeedsSourceHeight,GI_SOURCE_HEIGHT_PACKED_READ_WGSL } from "./gi_source_height_context.js";
import { GI_SECONDARY_MATERIAL_WGSL, giSecondaryHitMaterialWgsl,giCompactMaterialArenaWgsl } from "./gi_secondary_material.js";
export { GI_SECONDARY_MATERIAL_BYTES, GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl,giCompactMaterialArenaLayout,giCompactMaterialArenaFooter } from "./gi_secondary_material.js";
import { giHitMaterialWgsl } from "./gi_hit_material.js";
import {VIRTUAL_TEXTURE_SAMPLE_WGSL} from "../virtual_texture.js";
import type { NativeMaterialProgram } from "../native/native_material.js";

export const GI_SCENE_MATERIAL_BYTES = 48;
// diffuse.w is a shading-product qualification, not opacity. Both are exact
// at this ray; only the former may enter a direction-independent cell.
export const GI_SCENE_MATERIAL_STATUS = Object.freeze({ cacheable: 1, rayDependent: 2 });
export const GI_SCENE_MATERIAL_WORKGROUP = 32;
export const GI_SCENE_MATERIAL_SCAN_WORKGROUP = 256;

/** Explicit negative reason codes written to `diffuse.w` (shading) or `emission.w` (coverage)
 * as `-f32(reason)` when a hit cannot be evaluated through any Native material route (Card C C6). */
export const GI_MATERIAL_UNRESOLVED_REASON = Object.freeze({
  unsupportedInput: 1,
  missingSlot: 2,
  degenerateFootprint: 3,
  transparent: 4,
  missingBindingSet: 5,
  missingCoverage: 6,
});
export const GI_MATERIAL_UNRESOLVED_TAG = 0x80000000;

export const GI_SCENE_MATERIAL_WGSL = /* wgsl */ `
const GI_MATERIAL_CACHEABLE: f32 = ${GI_SCENE_MATERIAL_STATUS.cacheable}.0;
const GI_MATERIAL_RAY_DEPENDENT: f32 = ${GI_SCENE_MATERIAL_STATUS.rayDependent}.0;
struct GiSceneMaterial {
  diffuse: vec4f,
  emission: vec4f,
  normal: vec4f,
}
`;

export const GI_MATERIAL_QUEUE_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
struct GiMaterialQueueSettings { range: vec4u, }
@group(0) @binding(0) var<storage, read> gi_hits: array<GiSceneHit>;
@group(0) @binding(1) var<storage, read> gi_routes: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> gi_tickets: array<vec2u>;
// Two u32 words per route: [2*r] = route hit count, [2*r + 1] = exclusive prefix offset in gi_queue.
@group(0) @binding(3) var<storage, read_write> gi_counts: array<atomic<u32>>;
@group(0) @binding(4) var<uniform> gi_settings: GiMaterialQueueSettings;
@group(0) @binding(5) var<storage, read_write> gi_dispatch: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> gi_queue: array<u32>;
@group(0) @binding(7) var<storage, read_write> gi_materials: array<GiSceneMaterial>;

fn gi_stamp_unresolved(index: u32, isCoverage: bool, reason: u32) {
  let code = -f32(max(reason, 1u));
  if isCoverage {
    gi_materials[index].emission.w = code;
  } else {
    gi_materials[index].diffuse.w = code;
  }
}

@compute @workgroup_size(64)
fn gi_clear_material_counters(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg.x != 0u || wg.y != 0u || wg.z != 0u) {
    return;
  }
  let n = arrayLength(&gi_counts);
  for (var i = lid; i < n; i += 64u) {
    atomicStore(&gi_counts[i], 0u);
  }
}

@compute @workgroup_size(64)
fn gi_clear_material_indirect(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg.x != 0u || wg.y != 0u || wg.z != 0u) {
    return;
  }
  let nc = arrayLength(&gi_counts);
  for (var i = lid; i < nc; i += 64u) {
    atomicStore(&gi_counts[i], 0u);
  }
  let n = arrayLength(&gi_dispatch);
  for (var i = lid; i < n; i += 64u) {
    gi_dispatch[i] = vec4u(0u);
  }
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_classify_material(@builtin(global_invocation_id) id: vec3u) {
  let limit = min(gi_settings.range.y, arrayLength(&gi_hits));
  if id.x < arrayLength(&gi_tickets) {
    gi_tickets[id.x] = vec2u(0u, 0u);
  }
  if id.x >= limit {
    return;
  }
  let hit = gi_hits[id.x];
  if hit.identity.x != 1u {
    return;
  }
  let isCoverage = gi_settings.range.w != 0u;
  if isCoverage && (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u {
    return;
  }
  if hit.attributes.geometric.w == 0.0 {
    gi_stamp_unresolved(id.x, isCoverage, ${GI_MATERIAL_UNRESOLVED_REASON.degenerateFootprint}u);
    return;
  }
  if hit.identity.z >= arrayLength(&gi_routes) {
    gi_stamp_unresolved(id.x, isCoverage, ${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}u);
    return;
  }
  let pair = gi_routes[hit.identity.z];
  let route = select(pair.x, pair.y, isCoverage);
  if (route & 0x80000000u) != 0u {
    gi_stamp_unresolved(id.x, isCoverage, route & 0x7fffffffu);
    return;
  }
  if route == 0u || route > gi_settings.range.x {
    gi_stamp_unresolved(id.x, isCoverage, ${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}u);
    return;
  }
  let slot = atomicAdd(&gi_counts[(route - 1u) * 2u], 1u);
  let capacity = gi_settings.range.z;
  if slot < capacity && id.x < arrayLength(&gi_tickets) {
    gi_tickets[id.x] = vec2u(route, slot);
  }
}

var<workgroup> wg_route_scan: array<u32, ${GI_SCENE_MATERIAL_SCAN_WORKGROUP}>;

@compute @workgroup_size(${GI_SCENE_MATERIAL_SCAN_WORKGROUP})
fn gi_finalize_material(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg.x != 0u || wg.y != 0u || wg.z != 0u) {
    return;
  }
  let numRoutes = gi_settings.range.x;
  let cap = gi_settings.range.z;
  var base = 0u;
  var runningTotal = 0u;
  while base < numRoutes {
    let r = base + lid;
    var c = 0u;
    if r < numRoutes {
      c = min(cap, atomicLoad(&gi_counts[r * 2u]));
    }
    wg_route_scan[lid] = c;
    workgroupBarrier();
    for (var step = 0u; step < 8u; step++) {
      let stride = 1u << step;
      let srcIdx = select(0u, lid - stride, lid >= stride);
      let addend = select(0u, wg_route_scan[srcIdx], lid >= stride);
      workgroupBarrier();
      wg_route_scan[lid] += addend;
      workgroupBarrier();
    }
    let prefix = runningTotal + wg_route_scan[lid] - c;
    if r < numRoutes {
      atomicStore(&gi_counts[r * 2u], c);
      atomicStore(&gi_counts[r * 2u + 1u], prefix);
      gi_dispatch[r] = vec4u((c + ${GI_SCENE_MATERIAL_WORKGROUP - 1}u) / ${GI_SCENE_MATERIAL_WORKGROUP}u, 1u, 1u, prefix);
    }
    runningTotal += wg_route_scan[${GI_SCENE_MATERIAL_SCAN_WORKGROUP - 1}u];
    workgroupBarrier();
    base += ${GI_SCENE_MATERIAL_SCAN_WORKGROUP}u;
  }
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_scatter_material(@builtin(global_invocation_id) id: vec3u) {
  let limit = min(gi_settings.range.y, arrayLength(&gi_tickets));
  if id.x >= limit {
    return;
  }
  let ticket = gi_tickets[id.x];
  if ticket.x == 0u || ticket.x > gi_settings.range.x {
    return;
  }
  let routeIdx = ticket.x - 1u;
  let prefix = atomicLoad(&gi_counts[routeIdx * 2u + 1u]);
  let dst = prefix + ticket.y;
  if dst < arrayLength(&gi_queue) {
    gi_queue[dst] = id.x;
  }
}
`;

/** Only the actual exact-material profile clears status in its dispatched
 * classifier lanes, including misses and unresolved slots. */
export const GI_SECONDARY_MATERIAL_QUEUE_WGSL=GI_SECONDARY_MATERIAL_WGSL+
  GI_MATERIAL_QUEUE_WGSL.replace(
    "fn gi_stamp_unresolved(",
    "@group(0) @binding(8) var<storage,read_write> gi_secondary_materials:array<GiSecondaryMaterial>;\nfn gi_stamp_unresolved(")
    .replace("  let hit = gi_hits[id.x];",
      "  if(id.x < arrayLength(&gi_secondary_materials)){gi_secondary_materials[id.x].energy.w=0.0;}\n  let hit = gi_hits[id.x];");

/** A world transport sample resolves the actual source footprint (mip0 for
 * analytic point context); physical VT remapping is not a scene-content
 * change. A coarser/missing tile is an unresolved query, not an immutable
 * evaluated material or alpha fact. Raster streaming remains independent. */
function giPointSourceProgram(program:NativeMaterialProgram):NativeMaterialProgram {
  let source=program.source;
  if(program.virtualTextures){
    if(!source.includes(VIRTUAL_TEXTURE_SAMPLE_WGSL))throw new RangeError("Missing Native VT exact layout");
    const begin="  let vt_meta = native_vt_meta(material, metadata);";
    const marker="fn native_vt_sample_coord(";
    const i=VIRTUAL_TEXTURE_SAMPLE_WGSL.indexOf(marker),j=VIRTUAL_TEXTURE_SAMPLE_WGSL.indexOf(begin,i);
    if(i<0||j<0)throw new RangeError("Missing Native VT point route");
    let vt=VIRTUAL_TEXTURE_SAMPLE_WGSL.slice(0,j+begin.length)+
      "\n  if(native_gi_exact_point){let point=native_vt_lookup(table,material,metadata,0u,coord.uv);native_gi_point_valid=native_gi_point_valid&&point.generation!=0u&&point.level==0u;return native_vt_physical(atlas,filtering,point,vec2f(0.0),vec2f(0.0),linear);}" +
      VIRTUAL_TEXTURE_SAMPLE_WGSL.slice(j+begin.length);
    // Both single-channel and grouped lookups publish desired-page feedback
    // already. Reject the fallback as an authoritative persistent fact; a
    // previous true value stays true even when the atlas tile is evicted.
    vt=vt.replace("return native_vt_lookup_miss(table, vt_meta, target_level, target_info, entry, uv);",
      "native_gi_point_valid=false;return native_vt_lookup_miss(table, vt_meta, target_level, target_info, entry, uv);")
      .replace("return native_vt_lookup_group_miss(table, vt_meta, target_level, target_info, entry, uv);",
      "native_gi_point_valid=false;return native_vt_lookup_group_miss(table, vt_meta, target_level, target_info, entry, uv);");
    source=source.replace(VIRTUAL_TEXTURE_SAMPLE_WGSL,vt);
  }
  const check=`let code=(sampler_class&EENGINE_MATERIAL_SAMPLER_MIP_MASK)>>EENGINE_MATERIAL_SAMPLER_MIP_SHIFT;
    if(!eengine_texture_ref_valid(texture_ref)||(code!=0u&&code!=EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE)){
      native_gi_point_valid=false;return vec4f(0.0);
    }`;
  source=source.replaceAll("  let sdx = uv_dx * eengine_mip_bias_grad_scale;",`  if(native_gi_exact_point){${check}
    return textureSampleLevel(texture,texture_sampler,uv,layer,0.0);}
  let sdx = uv_dx * eengine_mip_bias_grad_scale;`);
  source=source.replaceAll("  if all(vec2f(textureDimensions(image, 0)) == logical) {",`  if(native_gi_exact_point){
    let texture_ref=reference;${check}
    if(any(vec2f(textureDimensions(image,0))<logical)){native_gi_point_valid=false;return vec4f(0.0);}
    return image_texture_level(image,image_sampler,layer,uv,logical,0,sampler_class&15u,
      (sampler_class&EENGINE_MATERIAL_SAMPLER_LINEAR)!=0u,anisotropy>1.0);
  }
  if all(vec2f(textureDimensions(image, 0)) == logical) {`);
  source=source.replaceAll("if reference == EENGINE_TEXTURE_REF_INVALID {","if reference == EENGINE_TEXTURE_REF_INVALID { if(native_gi_exact_point){native_gi_point_valid=false;}");
  return {...program,source:`var<private> native_gi_exact_point:bool;\nvar<private> native_gi_point_valid:bool;\n${source}`};
}

/** Actual sparse material packet storage: one lane index per admitted lane,
 * plus a bounded directory of packets of <=32 member lanes. No R*N lane arrays.
 * All offsets are derived from the complete allocation, never a transient count. */
export const GI_COMPACT_MATERIAL_PACKET_GROUP=256;
export function giCompactMaterialPacketLayout(count:number,routes:number){
  if(!Number.isSafeInteger(count)||count<1||!Number.isSafeInteger(routes)||routes<1||routes>8)throw new RangeError("Invalid material packet domain");
  const groups=Math.ceil(count/GI_COMPACT_MATERIAL_PACKET_GROUP),capacity=groups*GI_COMPACT_MATERIAL_PACKET_GROUP;
  return {capacity,groups,routes,packetCapacity:groups*8,payloadBytes:groups*(256+16*routes)*4,argsBytes:routes*16,classifyArgsBytes:16};
}
export function giCompactMaterialPacketsWgsl(routes:number,payload:string):string{return `
fn gi_material_packet_groups()->u32{return arrayLength(&${payload})/${256+16*routes}u;}
fn gi_material_packet_capacity()->u32{return gi_material_packet_groups()*8u;}
fn gi_material_packet_offset(route:u32,packet:u32)->u32{
  return gi_material_packet_groups()*256u+(route*gi_material_packet_capacity()+packet)*2u;
}
fn gi_material_packet_load(route:u32,packet:u32)->vec2u{
  if route>=${routes}u||packet>=gi_material_packet_capacity(){return vec2u(0u);}
  let at=gi_material_packet_offset(route,packet);return vec2u(${payload}[at],${payload}[at+1u]);
}
`;}
/** Classify exactly the actual launched old 32-lane span; the original
 * indirect x includes only the final padded workgroup. Stable raw identity
 * and frozen slot membership are the sole routing authorities. */
export function giCompactMaterialPacketClassifyWgsl(routes:number,selectedFallback=false):string{return `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
@group(0) @binding(0) var<storage,read_write> gi_fact_arena:array<u32>;
@group(0) @binding(1) var<storage,read> gi_rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> gi_slot_route:array<u32>;
@group(0) @binding(3) var<storage,read_write> gi_material_arena:array<u32>;
@group(0) @binding(4) var<storage,read_write> gi_packets:array<u32>;
@group(0) @binding(5) var<storage,read_write> gi_dispatch:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read> gi_input_dispatch:array<u32>;
@group(0) @binding(7) var<storage,read_write> gi_packet_extension_counter:array<atomic<u32>>;
@group(0) @binding(8) var<storage,read_write> gi_classify_dispatch:array<u32>;
${giCompactFactArenaWgsl("gi_fact_arena",true)}
${giCompactMaterialArenaWgsl("gi_material_arena",true)}
${giCompactMaterialPacketsWgsl(routes,"gi_packets")}
var<workgroup> routeCount:array<atomic<u32>,${routes}>;
var<workgroup> routeBase:array<u32,${routes}>;
@compute @workgroup_size(32) fn gi_reset_packets(@builtin(local_invocation_index) lid:u32){
  ${selectedFallback?"":"if lid<4u{atomicStore(&gi_packet_extension_counter[lid],0u);}"}
  if lid==0u{gi_classify_dispatch[0]=(gi_input_dispatch[0]+7u)/8u;gi_classify_dispatch[1]=1u;gi_classify_dispatch[2]=1u;gi_classify_dispatch[3]=0u;}
  if lid<${routes}u{
    let at=lid*4u;atomicStore(&gi_dispatch[at],0u);
    atomicStore(&gi_dispatch[at+1u],1u);atomicStore(&gi_dispatch[at+2u],1u);atomicStore(&gi_dispatch[at+3u],0u);
  }
}
@compute @workgroup_size(256) fn gi_classify_packets(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lid:u32){
  if lid<${routes}u{atomicStore(&routeCount[lid],0u);}
  workgroupBarrier();
  let cap=gi_compact_hit_capacity();let job=group.x*256u+lid;
  ${selectedFallback?`var index=0xffffffffu;if arrayLength(&gi_input_dispatch)>=${GI_SELECTED_EVENT_HEADER_WORDS}u&&job<gi_input_dispatch[3]&&job+${GI_SELECTED_EVENT_HEADER_WORDS}u<arrayLength(&gi_input_dispatch){index=gi_input_dispatch[job+${GI_SELECTED_EVENT_HEADER_WORDS}u];}`:"let index=job;"}
  var route=0xffffffffu;var localSlot=0u;
  if index<min(min(arrayLength(&gi_rays),cap),gi_compact_material_capacity())&&job<gi_input_dispatch[0]*32u{
    let identity=gi_compact_fact_vec(index*20u);
    var word=0x80000002u;
    if identity.x==1u&&identity.z<arrayLength(&gi_slot_route){word=gi_slot_route[identity.z];}
    var unknown:GiSecondaryMaterial;unknown.energy.x=f32(max(word&0x7fffffffu,1u));
    if word<${routes}u{unknown.energy.x=2.0;route=word;localSlot=atomicAdd(&routeCount[route],1u);}
    gi_compact_material_store(index,unknown);gi_compact_geometric_clear(index,cap);gi_compact_material_extension_clear(index);
  }
  workgroupBarrier();
  if lid<${routes}u{
    var prefix=0u;for(var r=0u;r<lid;r++){prefix+=atomicLoad(&routeCount[r]);}
    let n=atomicLoad(&routeCount[lid]);let packets=(n+31u)/32u;
    routeBase[lid]=prefix;
    if packets>0u{
      let first=atomicAdd(&gi_dispatch[lid*4u],packets);
      for(var p=0u;p<packets;p++){let at=gi_material_packet_offset(lid,first+p);gi_packets[at]=group.x*256u+prefix+p*32u;gi_packets[at+1u]=min(32u,n-p*32u);}
    }
  }
  workgroupBarrier();
  if route<${routes}u{gi_packets[group.x*256u+routeBase[route]+localSlot]=index;}
}
`;}

export function giSceneMaterialWgsl(program: NativeMaterialProgram, coverage: boolean, secondaryExact = false,compactGeometry?:string,packetRoutes=0): string {
  const secondary=secondaryExact&&!coverage;
  const pointTextures=(secondary||coverage)&&(program.virtualTextures===true||(program.textureQueries??[]).some(n=>n>0));
  if(pointTextures)program=giPointSourceProgram(program);
  const inputs=program.inputs??[];
  const productQueries=program.productQueries??[];
  const textureQueries=program.textureQueries??[];
  const reportUnresolved = (reason: string) => compactGeometry?`gi_compact_material_unknown(index,f32(${reason}));`:coverage
    ? `gi_materials[index].emission.w = -f32(${reason});`
    : `gi_materials[index].diffuse = vec4f(0.0, 0.0, 0.0, -f32(${reason}));`;
  const height = !coverage && giProgramNeedsSourceHeight(program);
  const pointHeight=secondary&&program.pointHeight===true;
  const needsRayContext = inputs.some(input => RAY_MATERIAL_INPUT_NAMES.includes(input.name));
  const rayExpressions = {
    [RAY_MATERIAL_INPUT.outgoing]: "vec4f(gi_hit_ray_outgoing(hit), 0.0)",
    [RAY_MATERIAL_INPUT.geometricNormal]: "vec4f(gi_hit_authored_geometric_normal(hit), 0.0)",
    [RAY_MATERIAL_INPUT.front]: "vec4f(f32(gi_hit_authored_front(hit)), 0.0, 0.0, 0.0)",
    // This owner evaluates actual world/secondary/coverage rays, even when a
    // ray happens to originate at the view camera. Never primary camera raster.
    [RAY_MATERIAL_INPUT.primary]: "vec4f(0.0)",
  } as Readonly<Record<string, string>>;
  const assignments = inputs.flatMap((input, index) => {
    const rayExpression = rayExpressions[input.name];
    if (input.domain === "geometry" && rayExpression !== undefined) {
      // Directional radiance is evaluated at this actual ray; no artificial
      // camera-oriented derivatives or different ray direction for a UV neighbor.
      return [`inputs.center[${index}u] = ${rayExpression};`,
        `inputs.x[${index}u] = ${pointHeight?`select(inputs.center[${index}u],vec4f(0.0),analyticHeight)`:`inputs.center[${index}u]`};`, `inputs.y[${index}u] = ${pointHeight?`select(inputs.center[${index}u],vec4f(0.0),analyticHeight)`:`inputs.center[${index}u]`};`];
    }
    if (input.domain === "dynamic") {
      const values = Array.from({ length: 4 }, (_, component) =>
        `native_material_constant(base, ${program.constants.length + 2 + index * 4 + component}u)`).join(", ");
      return [`inputs.center[${index}u] = vec4f(${values});`,
        `inputs.x[${index}u] = ${pointHeight?`select(inputs.center[${index}u],vec4f(0.0),analyticHeight)`:`inputs.center[${index}u]`};`, `inputs.y[${index}u] = ${pointHeight?`select(inputs.center[${index}u],vec4f(0.0),analyticHeight)`:`inputs.center[${index}u]`};`];
    }
    if(input.name==="_eeSourceObjectPosition"){
      const needsPoints=(program.inputPointCounts[index]??1)!==1;
      if(needsPoints&&!height)throw new RangeError("Source object position world derivatives require an explicit profile");
      return [`if((hit.identity.w & ${GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition}u)==0u||hit.attributes.uv1Footprint.w!=1.0){${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput}u`)}return;}`,
        `inputs.center[${index}u]=vec4f(hit.attributes.uv1Center.xy,hit.attributes.uv1Footprint.x,1.0);`,
        ...(needsPoints?[`inputs.x[${index}u]=context.attributes.uv0Footprint;`,
          `inputs.y[${index}u]=context.attributes.uv1Footprint;`]:[])];
    }
    if (input.name === "vertexColor") {
      return [`inputs.center[${index}u] = hit.attributes.color;`,
        `inputs.x[${index}u] = ${height ? "context.attributes.color" : "hit.attributes.color"};`,
        `inputs.y[${index}u] = ${height ? "context.attributes.tangent" : "hit.attributes.color"};`];
    }
    const uv = input.name === "uv0" ? "hit.uvUnknown.xy" : "hit.attributes.uv1Center.xy";
    const gradients = input.name === "uv0" ? "hit.attributes.uv0Footprint" : "hit.attributes.uv1Footprint";
    return [`inputs.center[${index}u] = vec4f(${uv}, 0.0, 0.0);`,
      `inputs.x[${index}u] = vec4f(${pointHeight?`select(${uv} + ${gradients}.xy,${gradients}.xy,analyticHeight)`:`${uv} + ${gradients}.xy`}, 0.0, 0.0);`,
      `inputs.y[${index}u] = vec4f(${pointHeight?`select(${uv} + ${gradients}.zw,${gradients}.zw,analyticHeight)`:`${uv} + ${gradients}.zw`}, 0.0, 0.0);`];
  });
  if(compactGeometry){
    if(!secondary)throw new RangeError("Compact material evaluation requires actual Native exact secondary route");
    return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giSecondaryHitMaterialWgsl(program)}
${compactGeometry}
@group(0) @binding(0) var<storage,read_write> gi_fact_arena:array<u32>;
@group(0) @binding(1) var<storage,read> gi_rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> gi_base:array<u32>;
@group(0) @binding(3) var<storage,read> gi_constants:array<f32>;
@group(0) @binding(4) var<storage,read_write> gi_material_arena:array<u32>;
@group(0) @binding(5) var<uniform> gi_route:vec4u;
@group(0) @binding(6) var<storage,read_write> gi_extension_counter:array<atomic<u32>>;
${giCompactFactArenaWgsl("gi_fact_arena",true)}
${giCompactMaterialArenaWgsl("gi_material_arena",true)}
${packetRoutes>0?`@group(0) @binding(7) var<storage,read> gi_packets:array<u32>;
${giCompactMaterialPacketsWgsl(packetRoutes,"gi_packets")}`:""}
fn native_material_constant(base:u32,offset:u32)->f32{return gi_constants[base+offset];}
fn gi_compact_material_unknown(index:u32,reason:f32){
  var unknown:GiSecondaryMaterial;unknown.energy.x=reason;
  gi_compact_material_store(index,unknown);
}
@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_evaluate_material(@builtin(global_invocation_id) id:vec3u${packetRoutes>0?",@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lid:u32":""}){
  ${packetRoutes>0?`let packet=gi_material_packet_load(gi_route.x,group.x);if lid>=packet.y{return;}let index=gi_packets[packet.x+lid];`:"let index=id.x;"}let capacity=gi_compact_hit_capacity();
  if index>=capacity||index>=gi_route.y||index>=arrayLength(&gi_rays)||index>=gi_compact_material_capacity(){return;}
  // Route zero member zero is the exclusive status/geometry initialization
  // owner. Other membership routes never clear a lane owned by another graph.
  ${packetRoutes>0?"":`if gi_route.x==0u&&(gi_route.z==0u||gi_route.z==1u){
    gi_compact_material_unknown(index,${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}.0);
    gi_compact_geometric_clear(index,capacity);gi_compact_material_extension_clear(index);
  }`}
  let fact=gi_compact_fact_load(index,capacity);
  if fact.identity.x!=1u||fact.identity.z>=arrayLength(&gi_base){return;}
  let slot=fact.identity.z;let base=gi_base[slot];
  if gi_route.w!=0u&&(slot>=gi_route.w||gi_route.w+slot>=arrayLength(&gi_base)||gi_base[gi_route.w+slot]+1u!=gi_route.z){return;}
  if base==0xffffffffu{return;}
  if (base&0x80000000u)!=0u{gi_compact_material_unknown(index,f32(max(base&0x7fffffffu,1u)));return;}
  let resolved=gi_compact_resolve_hit(fact,gi_rays[index]);
  let hit=resolved.hit;
  gi_compact_fact_store(index,capacity,hit);
  if !gi_hit_ray_context_valid(hit){${reportUnresolved("1u")}return;}
  ${(height&&!pointHeight||productQueries.some(n=>n>0))?`if hit.attributes.geometric.w==2.0{${reportUnresolved("1u")}return;}`:""}
  let context=resolved.context;
  ${height?`if (hit.identity.w&${GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)==0u{${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput}u`)}return;}
  ${pointHeight?"let analyticHeight=hit.attributes.geometric.w==2.0;":""}
  if context.attributes.normal.w!=${pointHeight?"select(1.0,2.0,analyticHeight)":"1.0"}{${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.degenerateFootprint}u`)}return;}`:""}
  ${pointTextures?"native_gi_exact_point=hit.attributes.geometric.w==2.0;native_gi_point_valid=true;":""}
  var inputs:NativeMaterialInputs;
  ${assignments.join("\n  ")}
  let full=gi_hit_material_secondary(base,inputs,hit,context);
  ${pointTextures?`if !native_gi_point_valid{${reportUnresolved("1u")}return;}`:""}
  ${program.secondaryExtended?`if full.energy.w==1.0&&bitcast<u32>(full.glossy.w)>=5u&&bitcast<u32>(full.glossy.w)<=7u{
    let ext=atomicAdd(&gi_extension_counter[0],1u);
    if !gi_compact_material_extension_store(index,ext,gi_secondary_extension){gi_compact_material_unknown(index,${GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput}.0);return;}

  }`:""}
  gi_compact_material_store(index,full);
}
`;
  }
  return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${height?GI_SOURCE_HEIGHT_PACKED_READ_WGSL:""}
${secondary ? GI_SECONDARY_MATERIAL_WGSL+giSecondaryHitMaterialWgsl(program) : giHitMaterialWgsl(program, coverage)}
@group(0) @binding(0) var<storage, read> gi_hits: array<GiSceneHit>;
@group(0) @binding(1) var<storage, read> gi_queue: array<u32>;
@group(0) @binding(2) var<storage, read> gi_counts: array<u32>;
@group(0) @binding(3) var<storage, read> gi_base: array<u32>;
@group(0) @binding(4) var<storage, read> gi_constants: array<f32>;
@group(0) @binding(5) var<storage, read_write> gi_materials: array<GiSceneMaterial>;
@group(0) @binding(6) var<uniform> gi_route: vec4u;
${secondary?"@group(0) @binding(7) var<storage,read_write> gi_secondary_materials:array<GiSecondaryMaterial>;":""}

fn native_material_constant(base: u32, offset: u32) -> f32 {
  return gi_constants[base + offset];
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_evaluate_material(@builtin(global_invocation_id) id: vec3u) {
  var index = id.x;
  var hit: GiSceneHit;
  var base = 0u;
  if gi_route.z != 0u {
    let limit = min(gi_route.y, min(arrayLength(&gi_hits), arrayLength(&gi_materials)));
    if index >= limit {
      return;
    }
    hit = gi_hits[index];
    if hit.identity.x != 1u ${coverage ? `|| (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u` : ""} {
      ${secondary?"if gi_route.z==2u&&gi_route.x!=0u{return;}gi_secondary_materials[index].energy.w=0.0;":""}
      ${coverage ? "" : `if index < arrayLength(&gi_materials) {
        gi_materials[index].diffuse = vec4f(0.0);
      }`}
      return;
    }
    if hit.attributes.geometric.w == 0.0 {
      ${coverage||secondary?"if gi_route.z==2u&&gi_route.x!=0u{return;}":""}
      ${secondary?"gi_secondary_materials[index].energy.w=0.0;":""}
      if index < arrayLength(&gi_materials) {
        ${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.degenerateFootprint}u`)}
      }
      return;
    }
    if hit.identity.z >= arrayLength(&gi_base) {
      ${coverage||secondary?"if gi_route.z==2u&&gi_route.x!=0u{return;}":""}
      ${secondary?"gi_secondary_materials[index].energy.w=0.0;":""}
      if index < arrayLength(&gi_materials) {
        ${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}u`)}
      }
      return;
    }
    base = gi_base[hit.identity.z];
    ${coverage||secondary?"if gi_route.z==2u&&base==0xffffffffu{return;}":""}
    ${secondary?"gi_secondary_materials[index].energy.w=0.0;":""}
    if (base & 0x80000000u) != 0u {
      if index < arrayLength(&gi_materials) {
        ${reportUnresolved("max(base & 0x7fffffffu, 1u)")}
      }
      return;
    }
  } else {
    let routeCount = min(gi_route.y, gi_counts[gi_route.x * 2u]);
    if id.x >= routeCount {
      return;
    }
    let queueOffset = gi_counts[gi_route.x * 2u + 1u];
    index = gi_queue[queueOffset + id.x];
    hit = gi_hits[index];
    base = gi_base[hit.identity.z];
  }
  ${needsRayContext||secondary ? `if (!gi_hit_ray_context_valid(hit)) {
    if index < arrayLength(&gi_materials) { ${reportUnresolved("1u")} }
    return;
  }` : ""}
  ${(height&&!pointHeight||productQueries.some(n=>n>0)||(!secondary&&!coverage&&textureQueries.length>0)) ? `if(hit.attributes.geometric.w==2.0){${reportUnresolved("1u")}return;}`:""}
  ${height ? `
  let logicalCount=arrayLength(&gi_materials);
  if((hit.identity.w & ${GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)==0u || arrayLength(&gi_hits)<logicalCount+(logicalCount+1u)/2u){
    ${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput}u`)}return;
  }
  let context=gi_read_source_height(gi_hits[logicalCount+index/2u],index);
  ${pointHeight?"let analyticHeight=hit.attributes.geometric.w==2.0;":""}
  if(context.attributes.normal.w!=${pointHeight?"select(1.0,2.0,analyticHeight)":"1.0"}){${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.degenerateFootprint}u`)}return;}
  ` : ""}
  ${pointTextures?"native_gi_exact_point=hit.attributes.geometric.w==2.0;native_gi_point_valid=true;":""}
  var inputs: NativeMaterialInputs;
  ${assignments.join("\n  ")}
  ${coverage ? `let outcome=gi_hit_coverage(base, inputs);
  ${pointTextures?`if(!native_gi_point_valid){${reportUnresolved("1u")}return;}`:""}
  gi_materials[index].emission.w = f32(outcome + 1u);` : secondary ? `
  ${height?"":"var context:GiSceneHit;"}
  let full=gi_hit_material_secondary(base,inputs,hit,context);
  ${pointTextures?`if(!native_gi_point_valid){${reportUnresolved("1u")}return;}`:""}
  ${program.secondaryExtended?`if(full.energy.w==1.0&&bitcast<u32>(full.glossy.w)>=5u&&bitcast<u32>(full.glossy.w)<=7u){
    let logicalCount=arrayLength(&gi_materials);
    if(arrayLength(&gi_secondary_materials)<2u*logicalCount){${reportUnresolved("1u")}return;}
    gi_secondary_materials[logicalCount+index]=gi_secondary_extension;
  }`:""}
  gi_secondary_materials[index]=full;
  // The compact buffer is the existing classifier/status product. This
  // exact profile must never masquerade as reusable packed material.
  gi_materials[index].diffuse=vec4f(0.0,0.0,0.0,select(-1.0,GI_MATERIAL_RAY_DEPENDENT,full.energy.w>0.0));
  ` : /* wgsl */ `
  let material = gi_hit_material(base, inputs${height ? ", hit.attributes.normal.xyz, context" : ""});
  if((bitcast<u32>(material.packedCoat)&0xc0000000u)==0x40000000u){${reportUnresolved("1u")}return;}
  ${height ? `
  gi_materials[index].diffuse=vec4f(material.diffuse,GI_MATERIAL_RAY_DEPENDENT);
  gi_materials[index].emission=vec4f(material.emission,material.packedCoat);
  gi_materials[index].normal=vec4f(material.tangentNormal,material.packedSpec);
  ` : `
  let normal = hit.attributes.normal.xyz;
  let tangent = hit.attributes.tangent;
  let basis = mat3x3f(tangent.xyz, cross(normal, tangent.xyz) * tangent.w, normal);
  let raw = basis * material.tangentNormal;
  let lengthSquared = dot(raw, raw);
  var mapped = normal;
  if lengthSquared > 1.0e-20 && lengthSquared < 1.0e20 {
    mapped = raw * inverseSqrt(lengthSquared);
  }
  gi_materials[index].diffuse = vec4f(material.diffuse, ${needsRayContext ? "GI_MATERIAL_RAY_DEPENDENT" : program.outputs._eeClosureDistribution!==undefined ? "select(GI_MATERIAL_RAY_DEPENDENT,GI_MATERIAL_CACHEABLE,(bitcast<u32>(material.packedCoat)&0x10000000u)!=0u)" : "GI_MATERIAL_CACHEABLE"});
  gi_materials[index].emission = vec4f(material.emission, material.packedCoat);
  gi_materials[index].normal = vec4f(mapped, material.packedSpec);
  // Same Native graph invocation. Normal consumers bind one record per hit;
  // the actual card birth binds an appended two-record capture per row.
  let cardCap=arrayLength(&gi_materials)/3u;
  if arrayLength(&gi_materials)%3u==0u&&cardCap>=arrayLength(&gi_hits)&&index<cardCap&&gi_card_native3.w==1.0{
    let at=cardCap+index*2u;
    gi_materials[at]=GiSceneMaterial(gi_card_native0,gi_card_native1,vec4f(mapped,gi_card_native2.w));
    gi_materials[at+1u]=GiSceneMaterial(gi_card_native3,vec4f(0),vec4f(0));
  }
`}
`}
}
`;
}
