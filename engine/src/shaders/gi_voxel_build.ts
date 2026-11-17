import { worldRaySourceWgsl } from "./world_ray_geometry.js";
import { WORLD_RAY_INTERSECTION_WGSL } from "./world_ray_intersection.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GI_V3_EXCEPTION_WGSL } from "../render/gi/v3/GiV3Abi.js";
import { VIRTUAL_TEXTURE_FEEDBACK_WGSL } from "./virtual_texture.js";
import { GI_QUERY_ABI_WGSL } from "../render/gi/v3/GiQueryAbi.js";

/** PORT: Solstice 7f12a9e7, MIT. voxelize_triangle/clip_span projection,
 * widened row edges, plane spread and bounded column scan retained.
 * See gi_voxel-LICENSE.txt. Coverage is deterministic, not stochastic MASK. */
export const GI_VOXEL_SCAN_WGSL = /* wgsl */ `
fn clip_span(span: vec2f, slope: f32, offset: f32) -> vec2f {
  if (slope > 0.0) { return vec2f(max(span.x, -offset / slope), span.y); }
  if (slope < 0.0) { return vec2f(span.x, min(span.y, -offset / slope)); }
  return select(vec2f(1.0, 0.0), span, offset >= 0.0);
}
struct Fragment {
  valid: bool,
  bary: vec2f,
  area: f32,
}
// Clip in barycentric coordinates. The centroid is inside the actual fragment,
// including narrow slivers whose voxel centre is outside the triangle.
fn voxel_fragment(a: vec3f, b: vec3f, c: vec3f, cell: vec3f) -> Fragment {
  var first: array<vec3f, 12>;
  var second: array<vec3f, 12>;
  first[0] = vec3f(1.0, 0.0, 0.0);
  first[1] = vec3f(0.0, 1.0, 0.0);
  first[2] = vec3f(0.0, 0.0, 1.0);
  var count = 3u;
  for (var plane = 0u; plane < 6u; plane++) {
    if (count == 0u) { break; }
    let axis = plane / 2u;
    let upper = (plane & 1u) != 0u;
    let boundary = cell[axis] + select(-0.00001, 1.00001, upper);
    var written = 0u;
    var prior = first[count - 1u];
    var prior_value = dot(prior, vec3f(a[axis], b[axis], c[axis])) - boundary;
    var prior_inside = select(prior_value >= 0.0, prior_value <= 0.0, upper);
    for (var i = 0u; i < count; i++) {
      let current = first[i];
      let value = dot(current, vec3f(a[axis], b[axis], c[axis])) - boundary;
      let inside = select(value >= 0.0, value <= 0.0, upper);
      if (inside != prior_inside) {
        if (written >= 12u) { return Fragment(false, vec2f(0.0), 0.0); }
        second[written] = mix(prior, current, prior_value / (prior_value - value));
        written++;
      }
      if (inside) {
        if (written >= 12u) { return Fragment(false, vec2f(0.0), 0.0); }
        second[written] = current;
        written++;
      }
      prior = current;
      prior_value = value;
      prior_inside = inside;
    }
    count = written;
    first = second;
  }
  if (count < 3u) { return Fragment(false, vec2f(0.0), 0.0); }
  var bary = vec3f(0.0);
  var area = 0.0;
  for (var i = 0u; i < count; i++) { bary += first[i]; }
  bary /= f32(count);
  let origin = a * first[0].x + b * first[0].y + c * first[0].z;
  for (var i = 1u; i + 1u < count; i++) {
    let p = a * first[i].x + b * first[i].y + c * first[i].z;
    let q = a * first[i + 1u].x + b * first[i + 1u].y + c * first[i + 1u].z;
    area += length(cross(p - origin, q - origin)) * 0.5;
  }
  return Fragment(true, bary.yz, area);
}
`;

export function giVoxelBuildWgsl(materialSource: string, virtualTextures: boolean): string {
  // Reuse the authoritative VG decoder; this staged geometry path uses the real
  // GpuScene source, not the WorldRay instance wrapper at binding 4.
  const decode = worldRaySourceWgsl().replace(
    "@group(0) @binding(4) var<storage, read> instances: array<WorldRayInstance>;", "");
  return /* wgsl */ `
${decode}
${GPU_INSTANCE_RECORD_WGSL}
${GI_V3_EXCEPTION_WGSL}
${GI_QUERY_ABI_WGSL}
${GI_VOXEL_SCAN_WGSL}
${WORLD_RAY_INTERSECTION_WGSL}
struct Params {
  geometry: GeometrySettings,
  counts: vec4u, // fragment capacity, attachment capacity, brick count, segment
  offsets: vec4u, // M1 build queue word, cell capacity, material route word, constant word
  revisions: vec4u, // geometry, material, phase, program segment
}
struct Brick { key: vec4i, low: vec4f, high: vec4f, previous: vec4u, }
struct Row { flags: u32, count: u32, offset: u32, state: u32, slot: u32, generation: u32, dirty: u32, reserved: u32, }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> brick_directory: array<Brick>;
@group(0) @binding(3) var<storage, read_write> source_rows: array<Row>;
@group(0) @binding(4) var<storage, read> assignments: array<vec4u>;
@group(0) @binding(5) var<storage, read> source_catalog: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> data: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> fragments: array<vec4u>;
@group(0) @binding(14) var<storage, read> exact_as:array<u32>;
@group(1) @binding(0) var<storage, read_write> attachments: array<GiExceptionSurface>;
@group(1) @binding(1) var<storage, read> identities: array<vec4u>;
@group(1) @binding(2) var<storage, read> material_data: array<u32>;
@group(1) @binding(3) var<storage, read_write> attributes: array<vec4u>;
${virtualTextures ? VIRTUAL_TEXTURE_FEEDBACK_WGSL : ""}
fn native_material_constant(base: u32, slot: u32) -> f32 {
  return bitcast<f32>(material_data[params.offsets.w + base + slot]);
}
var<private> gi_vt_invalid: bool = false;
${materialSource.replaceAll("if hit.generation == 0u { return vec4f(0.0); }", "if hit.generation == 0u { gi_vt_invalid = true; return vec4f(0.0); }")}
fn route(slot: u32) -> vec4u {
  let at = params.offsets.z + slot * 4u;
  if (at + 3u >= params.offsets.w) { return vec4u(0u); }
  return vec4u(material_data[at], material_data[at + 1u], material_data[at + 2u], material_data[at + 3u]);
}
fn global_brick(local:u32)->u32 {return params.revisions.w+local;}
fn cell_word(cell: u32) -> u32 { return 32u + cell * 8u; }
fn finite3(v: vec3f) -> bool { return all((bitcast<vec3u>(v) & vec3u(0x7f800000u)) != vec3u(0x7f800000u)); }
fn write_fragment(cell: u32, candidate: u32, primitive: u32, fragment: Fragment, risk: u32, sides: u32) {
  let at = cell_word(cell);
  if (params.revisions.z == 0u) {
    let old = atomicAdd(&data[at], 1u);
    if (old == 0xffffffffu) { atomicOr(&data[0], 1u); }
    atomicMin(&data[at + 1u], candidate);
    atomicOr(&data[at + 2u], risk);
    let prior_sides=atomicAdd(&data[at + 7u], sides);
    if(prior_sides>0xffffffffu-sides) {atomicOr(&data[0],32u);}
  } else {
    let cursor = atomicAdd(&data[at + 5u], 1u);
    let index = atomicLoad(&data[at + 3u]) + cursor;
    if (index >= params.counts.x || cursor >= atomicLoad(&data[at])) { atomicOr(&data[0], 2u); return; }
    var attachment = 0xffffffffu;
    if (atomicLoad(&data[at + 6u]) == 2u) {
      attachment = atomicLoad(&data[at + 4u]) + atomicAdd(&data[at + 7u], sides);
      if (attachment >= params.counts.y || sides > params.counts.y - attachment) {
        atomicOr(&data[0], 2u);
        return;
      }
    }
    fragments[index * 2u] = vec4u(candidate, primitive, cell, sides);
    fragments[index * 2u + 1u] = vec4u(bitcast<vec2u>(fragment.bary), bitcast<u32>(fragment.area), attachment);
  }
}
fn scan_triangle(a: vec3f, b: vec3f, c: vec3f, brick: u32, candidate: u32, primitive: u32, flags: u32) {
  let face = cross(b - a, c - a);
  let absolute = abs(face);
  var u = 0u; var v = 1u; var w = 2u;
  if (absolute.x >= absolute.y && absolute.x >= absolute.z) { u = 1u; v = 2u; w = 0u; }
  else if (absolute.y >= absolute.z) { u = 0u; v = 2u; w = 1u; }
  // Exact zero area has no surface measure. Near-degenerate nonzero faces are
  // not discarded by the donor's fixed 1e-8 threshold.
  if (!finite3(face)) { atomicOr(&data[0], 4u); return; }
  if (absolute[w] == 0.0) { return; }
  let aa = vec2f(a[u], a[v]); let bb = vec2f(b[u], b[v]); let cc = vec2f(c[u], c[v]);
  let low = clamp(floor(min(min(aa, bb), cc) - 0.00001), vec2f(0.0), vec2f(7.0));
  let high = clamp(floor(max(max(aa, bb), cc) + 0.00001), vec2f(0.0), vec2f(7.0));
  let orientation = select(-1.0, 1.0, (bb.x-aa.x)*(cc.y-aa.y)-(bb.y-aa.y)*(cc.x-aa.x) >= 0.0);
  let e0 = vec2f(aa.y-bb.y, bb.x-aa.x)*orientation;
  let e1 = vec2f(bb.y-cc.y, cc.x-bb.x)*orientation;
  let e2 = vec2f(cc.y-aa.y, aa.x-cc.x)*orientation;
  let bias0 = -dot(e0,aa)+(abs(e0.x)+abs(e0.y))*0.50001;
  let bias1 = -dot(e1,bb)+(abs(e1.x)+abs(e1.y))*0.50001;
  let bias2 = -dot(e2,cc)+(abs(e2.x)+abs(e2.y))*0.50001;
  let du = -face[u]/face[w]; let dv = -face[v]/face[w];
  let base = a[w]-du*aa.x-dv*aa.y;
  let spread = 0.5*(abs(du)+abs(dv));
  for (var y = low.y; y <= high.y; y += 1.0) {
    let py = y+0.5;
    var span = vec2f(low.x+0.5,high.x+0.5);
    span=clip_span(span,e0.x,e0.y*py+bias0);
    span=clip_span(span,e1.x,e1.y*py+bias1);
    span=clip_span(span,e2.x,e2.y*py+bias2);
    if (span.x>span.y) { continue; }
    for(var x=ceil(span.x-0.5);x<=floor(span.y-0.5);x+=1.0) {
      let depth=base+du*(x+0.5)+dv*py;
      let first=max(0,i32(floor(depth-spread-0.00001)));
      let last=min(7,i32(floor(depth+spread+0.00001)));
      for(var z=first;z<=last;z++) {
        var coord=vec3u(0u);coord[u]=u32(x);coord[v]=u32(y);coord[w]=u32(z);
        let fragment=voxel_fragment(a,b,c,vec3f(coord));
        if (!fragment.valid) { continue; }
        let center=vec2f(x+0.5,py);
        // A partial projected cell may close a real opening: require exact.
        let inside0=dot(e0,center)-dot(e0,aa)-(abs(e0.x)+abs(e0.y))*0.5;
        let inside1=dot(e1,center)-dot(e1,bb)-(abs(e1.x)+abs(e1.y))*0.5;
        let inside2=dot(e2,center)-dot(e2,cc)-(abs(e2.x)+abs(e2.y))*0.5;
        let longest=max(max(dot(b-a,b-a),dot(c-a,c-a)),dot(c-b,c-b));
        let near_degenerate=length(face)<longest*0.00001;
        let risky=flags | select(0u,4u,min(min(inside0,inside1),inside2)<0.00001) |
          select(0u,8u,near_degenerate);
        write_fragment(brick*512u+coord.x+8u*coord.y+64u*coord.z,candidate,primitive,fragment,risky,select(1u,2u,(flags&2u)!=0u));
      }
    }
  }
}
@compute @workgroup_size(128)
fn coverage(@builtin(workgroup_id) group: vec3u,@builtin(local_invocation_index) lane:u32) {
  let local_brick=group.x;
  let brick=global_brick(local_brick);
  if(local_brick>=params.counts.z || source_rows[brick].state!=2u || atomicLoad(&data[0])!=0u) { return; }
  let row=source_rows[brick];
  for(var reference=row.offset;reference<row.offset+row.count;reference++) {
    let assignment=assignments[reference];
    if(assignment.z!=params.revisions.x) {atomicOr(&data[0],4096u);continue;}
    let catalog_at=4u+assignment.y*4u;
    if(source_catalog[catalog_at+1u].x!=params.counts.w) { continue; }
    let local=source_catalog[catalog_at+1u].y;
    let at=8u+local*28u;
    let instance=source_instances[assignment.x];
    let model=eengine_instance_current_object_to_world(instance);
    geometry=params.geometry;
    geometry.asset=product_heap[at+7u];
    geometry.asset_reference=instance.geometry_record_index;
    geometry.cut_begin=local;geometry.cut_count=1u;
    geometry.primitive_begin=product_heap[geometry.prefix_word+local];
    geometry.primitive_count=product_heap[at+3u];
    if(geometry.primitive_count>128u) {atomicOr(&data[0],8192u);continue;}
    if(reference>0x01ffffffu) { atomicOr(&data[0],8u); return; }
    for(var triangle_index=lane;triangle_index<geometry.primitive_count;triangle_index+=128u) {
      let tri=query_triangle(triangle_index);
      if(!tri.valid) { atomicOr(&data[0],16u); continue; }
      let low = brick_directory[brick].low.xyz;
      let h = (brick_directory[brick].high.xyz - low) * 0.125;
      let a = ((model * vec4f(tri.p0, 1.0)).xyz - low) / h;
      let b = ((model * vec4f(tri.p1, 1.0)).xyz - low) / h;
      let c = ((model * vec4f(tri.p2, 1.0)).xyz - low) / h;
      let material=route(instance.material_handle);
      let flags=select(0u,1u,(material.w&2u)!=0u)|select(0u,2u,(instance.flags&16u)!=0u);
      scan_triangle(a,b,c,local_brick,reference*128u+triangle_index,tri.source_primitive,flags);
    }
  }
}

@compute @workgroup_size(128)
fn clear(@builtin(global_invocation_id) id:vec3u) {
  if(id.x<params.offsets.y) {
    let at=cell_word(id.x);
    for(var word=0u;word<8u;word++) { atomicStore(&data[at+word],0u); }
    atomicStore(&data[at+1u],0xffffffffu);
  }
}
var<workgroup> prefix:array<vec2u,128>;
@compute @workgroup_size(128)
fn admit(@builtin(local_invocation_index) lane:u32) {
  let span=(params.offsets.y+127u)/128u;
  let first=lane*span;
  var total=vec2u(0u);
  for(var cell=first;cell<min(first+span,params.offsets.y);cell++) {
    let at=cell_word(cell);
    let count=atomicLoad(&data[at]);
    let exact=atomicLoad(&data[at+2u])!=0u||count>1u;
    let value=vec2u(count,select(0u,atomicLoad(&data[at+7u]),exact));
    if(any(total+value<total)) { atomicOr(&data[0],32u); }
    total+=value;
  }
  prefix[lane]=total;
  workgroupBarrier();
  for(var step=1u;step<128u;step*=2u) {
    var prior=vec2u(0u);
    if(lane>=step) { prior=prefix[lane-step]; }
    workgroupBarrier();
    if(any(prefix[lane]+prior<prefix[lane])) { atomicOr(&data[0],32u); }
    prefix[lane]+=prior;
    workgroupBarrier();
  }
  var offset=prefix[lane]-total;
  for(var cell=first;cell<min(first+span,params.offsets.y);cell++) {
    let at=cell_word(cell);
    let count=atomicLoad(&data[at]);
    let exact=atomicLoad(&data[at+2u])!=0u||count>1u;
    atomicStore(&data[at+3u],offset.x);
    atomicStore(&data[at+4u],offset.y);
    atomicStore(&data[at+6u],select(1u,2u,exact));
    offset+=vec2u(count,select(0u,atomicLoad(&data[at+7u]),exact));
    atomicStore(&data[at+7u],0u);
  }
  if(lane==127u) {
    let total_count=prefix[127];
    atomicStore(&data[1],total_count.x);atomicStore(&data[2],total_count.y);
    if(total_count.x>params.counts.x||total_count.y>params.counts.y) { atomicOr(&data[0],64u); }
    atomicStore(&data[8],select((total_count.x+127u)/128u,0u,atomicLoad(&data[0])!=0u));
    atomicStore(&data[9],1u);
    atomicStore(&data[10],1u);
  }
}
fn setup_fragment(index:u32)->QueryTriangle {
  let candidate=fragments[index*2u].x;
  let reference=candidate/128u;
  let assignment=assignments[reference];
  let catalog_at=4u+assignment.y*4u;
  var result:QueryTriangle;
  if(source_catalog[catalog_at+1u].x!=params.counts.w) { return result; }
  let local=source_catalog[catalog_at+1u].y;
  geometry=params.geometry;
  geometry.asset=product_heap[8u+local*28u+7u];
  geometry.asset_reference=source_instances[assignment.x].geometry_record_index;
  geometry.cut_begin=local;geometry.cut_count=1u;
  geometry.primitive_begin=product_heap[geometry.prefix_word+local];
  geometry.primitive_count=product_heap[8u+local*28u+3u];
  // Local decoding index is carried independently of persistent identity.
  let triangle=query_triangle(candidate%128u);
  if(triangle.valid&&triangle.source_primitive==fragments[index*2u].y) { return triangle; }
  return result;
}
fn fragment_inputs(triangle:QueryTriangle,instance:EEngineInstanceRecord,bary:vec2f,h:f32)->WorldRayMaterialInputs {
  var hit:WorldRayMaterialInputs;
  let weights=vec3f(1.0-bary.x-bary.y,bary);
  let v0=frame_triangle_corner(triangle.primitive,0u);
  let v1=frame_triangle_corner(triangle.primitive,1u);
  let v2=frame_triangle_corner(triangle.primitive,2u);
  let model=eengine_instance_current_object_to_world(instance);
  let a=(model*vec4f(triangle.p0,1.0)).xyz;
  let b=(model*vec4f(triangle.p1,1.0)).xyz;
  let c=(model*vec4f(triangle.p2,1.0)).xyz;
  let edge1=b-a;let edge2=c-a;
  let face=cross(edge1,edge2);let normal=normalize(face);
  let tangent=normalize(select(edge2,edge1,dot(edge1,edge1)>dot(edge2,edge2)));
  let dx=tangent*h;let dy=cross(normal,tangent)*h;
  let magnitude=max(max(length(edge1),length(edge2)),1e-20);
  let e1=edge1/magnitude;let e2=edge2/magnitude;let f=cross(e1,e2);
  let determinant=dot(f,f);
  let bx=vec2f(dot(cross(dx/magnitude,e2),f),dot(cross(e1,dx/magnitude),f))/determinant;
  let by=vec2f(dot(cross(dy/magnitude,e2),f),dot(cross(e1,dy/magnitude),f))/determinant;
  let uv0=frame_vertex_uv(v0,0u);let uv1=frame_vertex_uv(v1,0u);let uv2=frame_vertex_uv(v2,0u);
  let vv0=frame_vertex_uv(v0,1u);let vv1=frame_vertex_uv(v1,1u);let vv2=frame_vertex_uv(v2,1u);
  let col0=frame_vertex_color(v0);let col1=frame_vertex_color(v1);let col2=frame_vertex_color(v2);
  hit.object_position=triangle.p0*weights.x+triangle.p1*weights.y+triangle.p2*weights.z;
  hit.position=a*weights.x+b*weights.y+c*weights.z;
  hit.object_normal=normalize(frame_vertex_normal(v0).xyz*weights.x+frame_vertex_normal(v1).xyz*weights.y+frame_vertex_normal(v2).xyz*weights.z);
  let cofactor=mat3x3f(cross(model[1].xyz,model[2].xyz),cross(model[2].xyz,model[0].xyz),cross(model[0].xyz,model[1].xyz));
  hit.normal=normalize(cofactor*hit.object_normal/dot(model[0].xyz,cross(model[1].xyz,model[2].xyz)));
  hit.color=col0*weights.x+col1*weights.y+col2*weights.z;
  hit.uv0=uv0*weights.x+uv1*weights.y+uv2*weights.z;hit.uv1=vv0*weights.x+vv1*weights.y+vv2*weights.z;
  hit.uv0_dx=(uv1-uv0)*bx.x+(uv2-uv0)*bx.y;hit.uv0_dy=(uv1-uv0)*by.x+(uv2-uv0)*by.y;
  hit.uv1_dx=(vv1-vv0)*bx.x+(vv2-vv0)*bx.y;hit.uv1_dy=(vv1-vv0)*by.x+(vv2-vv0)*by.y;
  hit.object_dx=(triangle.p1-triangle.p0)*bx.x+(triangle.p2-triangle.p0)*bx.y;
  hit.object_dy=(triangle.p1-triangle.p0)*by.x+(triangle.p2-triangle.p0)*by.y;
  hit.world_dx=dx;hit.world_dy=dy;hit.color_dx=(col1-col0)*bx.x+(col2-col0)*bx.y;
  hit.color_dy=(col1-col0)*by.x+(col2-col0)*by.y;
  hit.hash_seed=0u;
  return hit;
}
fn pack_normal(n:vec3f)->u32 {
  var p=n/(abs(n.x)+abs(n.y)+abs(n.z));
  if(p.z<0.0) { p=vec3f((1.0-abs(p.yx))*select(vec2f(-1.0),vec2f(1.0),p.xy>=vec2f(0.0)),p.z); }
  return pack2x16snorm(p.xy);
}
// Each exact fragment retains its own native rho/Le. The cell winner is only
// the ordinary surface; it must never supply another fragment's transport.
fn fragment_material_word(index:u32)->u32 {
  return params.offsets.y*4u+index*3u;
}
fn gi_fragment_material(index:u32)->vec4u {
  return attributes[fragment_material_word(index)];
}
fn fragment_shading_normal(triangle:QueryTriangle,instance:EEngineInstanceRecord,bary:vec2f,mapped:vec4f)->vec3f {
  let weights=vec3f(1.0-bary.x-bary.y,bary);
  let v0=frame_triangle_corner(triangle.primitive,0u);
  let v1=frame_triangle_corner(triangle.primitive,1u);
  let v2=frame_triangle_corner(triangle.primitive,2u);
  let object_normal=normalize(frame_vertex_normal(v0).xyz*weights.x+frame_vertex_normal(v1).xyz*weights.y+frame_vertex_normal(v2).xyz*weights.z);
  let object_tangent=frame_vertex_tangent(v0)*weights.x+frame_vertex_tangent(v1)*weights.y+frame_vertex_tangent(v2)*weights.z;
  let model=eengine_instance_current_object_to_world(instance);
  let a=model[0].xyz;let b=model[1].xyz;let c=model[2].xyz;
  let cofactor=mat3x3f(cross(b,c),cross(c,a),cross(a,b));
  let determinant=dot(a,cross(b,c));
  let normal=normalize(cofactor*object_normal/determinant);
  let transformed=(model*vec4f(object_tangent.xyz,0.0)).xyz;
  var tangent_vector=transformed-normal*dot(normal,transformed);
  if(dot(tangent_vector,tangent_vector)<1e-20) {
    // A missing/parallel authored tangent has no normal-map basis. Retain the
    // geometry-derived orthogonal frame instead of publishing NaNs.
    let axis=select(vec3f(1.0,0.0,0.0),vec3f(0.0,1.0,0.0),abs(normal.x)>0.9);
    tangent_vector=cross(axis,normal);
  }
  let tangent=normalize(tangent_vector);
  let bitangent=cross(normal,tangent)*select(-1.0,1.0,object_tangent.w*determinant>=0.0);
  if(mapped.w<=0.5) {return normal;}
  return normalize(mat3x3f(tangent,bitangent,normal)*mapped.xyz);
}

struct GiLocalExactHit {
  status:u32,
  fragment:u32,
  attachment:u32,
  side:u32,
  distance:f32,
  bary:vec2f,
  uncertain: f32,
  visited: u32,
  tested: u32,
}
fn fragment_attachment(index:u32,side:u32)->u32 {
  return fragments[index*2u+1u].w+side;
}
// Full projected coverage proves a single plane patch covers the whole cell
// cross-section. Intersect that plane, never its inflated occupancy boundary.
// This remains safe for an isolated single-sided thin sheet and needs no source
// payload after ordinary pages have been released.
fn gi_ordinary_cell(cell:u32,origin:vec3f,direction:vec3f,t_min:f32,t_max:f32)->GiLocalExactHit {
  var result=GiLocalExactHit(1u,0xffffffffu,0xffffffffu,0u,t_max,vec2f(0.0),t_max,0u,0u);
  if(cell>=params.offsets.y||atomicLoad(&data[4])!=params.revisions.x) {result.status=2u;return result;}
  let at=cell_word(cell);
  if(atomicLoad(&data[at+6u])!=1u||atomicLoad(&data[at])!=1u) {result.status=2u;return result;}
  let plane=bitcast<vec4f>(attributes[cell*4u+3u]);
  let denominator=dot(plane.xyz,direction);
  if(denominator>=0.0) {return result;}
  let distance=-(dot(plane.xyz,origin)+plane.w)/denominator;
  if(distance>=t_min&&distance<=t_max) {
    result=GiLocalExactHit(0u,atomicLoad(&data[at+3u]),0xffffffffu,0u,distance,vec2f(0.0),t_max,0u,0u);
  }
  return result;
}
// Only a caller already inside this cell/brick interval may invoke this helper.
// It never traverses a global scene and alpha rejection continues to later hits.
fn gi_local_exact_cell(cell: u32, ray: GiQueryInput, t_min: f32, t_max: f32) -> GiLocalExactHit {
  let origin = ray.origin.xyz;
  let direction = ray.direction.xyz;
  var result = GiLocalExactHit(1u, 0xffffffffu, 0xffffffffu, 0u, t_max, vec2f(0.0), 3.402823466e38, 0u, 0u);
  if (cell >= params.offsets.y || atomicLoad(&data[4]) != params.revisions.x) {
    result.status = 2u;
    return result;
  }
  let at = cell_word(cell);
  if (atomicLoad(&data[at + 6u]) != 2u) {
    result.status = 2u;
    return result;
  }
  // A sealed generation may release ordinary-only pages. Route before decoding
  // so another shard/bin cannot dereference their retired payload locations.
  let begin = atomicLoad(&data[at + 3u]);
  let count = atomicLoad(&data[at]);
  for (var index = begin; index < begin + count; index++) {
    let fragment = fragments[index * 2u];
    let assignment = assignments[fragment.x / 128u];
    let catalog_at = 4u + assignment.y * 4u;
    let instance = source_instances[assignment.x];
    if (source_catalog[catalog_at + 1u].x != params.counts.w ||
        instance.geometry_record_index != params.geometry.instance_first) {
      continue;
    }
    let local = source_catalog[catalog_at + 1u].y;
    let global_primitive = product_heap[params.geometry.prefix_word + local] + fragment.x % 128u;
    if (global_primitive < params.geometry.instance_count ||
        global_primitive - params.geometry.instance_count >= params.geometry.group_begin) {
      continue;
    }
    let material_route = route(instance.material_handle);
    if (material_route.w == 0u) {
      continue;
    }
    result.visited++;
    let decoded = setup_fragment(index);
    if (!decoded.valid) {
      result.status = 5u;
      return result;
    }
    let base = params.geometry.reserved0;
    if (exact_as[base + 2u] != 0u || exact_as[base] != params.geometry.group_begin) {
      result.status = 5u;
      return result;
    }
    let primitive = global_primitive - params.geometry.instance_count;
    let position = params.geometry.reserved2 + primitive * 12u;
    if (exact_as[position + 3u] == 0u) {
      result.status = 2u;
      return result;
    }
    let model = eengine_instance_current_object_to_world(instance);
    var triangle = decoded;
    triangle.p0 = (model * vec4f(bitcast<vec3f>(vec3u(exact_as[position], exact_as[position + 1u], exact_as[position + 2u])), 1.0)).xyz;
    triangle.p1 = (model * vec4f(bitcast<vec3f>(vec3u(exact_as[position + 4u], exact_as[position + 5u], exact_as[position + 6u])), 1.0)).xyz;
    triangle.p2 = (model * vec4f(bitcast<vec3f>(vec3u(exact_as[position + 8u], exact_as[position + 9u], exact_as[position + 10u])), 1.0)).xyz;
    result.tested++;
    let hit = triangle_hit(origin, direction, triangle, t_min, result.distance);
    if (!hit.accepted) {
      continue;
    }
    let side = select(1u, 0u, hit.front != 0u);
    if (side >= fragment.w) {
      continue;
    }
    if (gi_query_self(ray, identities[assignment.x],
        vec4u(instance.product_table_slot, geometry.generation, instance.geometry_record_index, fragment.y), side, hit.t)) {
      continue;
    }
    if ((material_route.w & 2u) != 0u) {
      var inputs = fragment_inputs(decoded, instance, hit.bary, 0.0);
      inputs.hash_seed = alpha_hash_instance_seed(identities[assignment.x].x, identities[assignment.x].y);
      gi_vt_invalid = false;
      let accepted = world_ray_material_coverage(material_route, inputs);
      if (gi_vt_invalid) {
        result.uncertain = min(result.uncertain, hit.t);
        continue;
      }
      if (!accepted) {
        continue;
      }
    }
    if (result.status == 0u && hit.t == result.distance &&
        (fragment.x > fragments[result.fragment * 2u].x ||
         (fragment.x == fragments[result.fragment * 2u].x && side >= result.side))) {
      continue;
    }
    result.status = 0u;
    result.fragment = index;
    result.attachment = fragment_attachment(index, side);
    result.side = side;
    result.distance = hit.t;
    result.bary = hit.bary;
  }
  return result;
}
@compute @workgroup_size(128)
fn resolve(@builtin(global_invocation_id) id:vec3u) {
  if(atomicLoad(&data[0])!=0u||id.x>=atomicLoad(&data[1])) { return; }
  let triangle=setup_fragment(id.x);
  if(!triangle.valid) { return; } // another immutable segment resolves this fragment
  let fragment=fragments[id.x*2u];let numeric=fragments[id.x*2u+1u];
  let cell=fragment.z;let at=cell_word(cell);
  let bank=params.revisions.z>>1u;
  let surface_offset=numeric.w;
  if(atomicLoad(&data[at+6u])==2u) {
    if(surface_offset/1048576u!=bank&&(surface_offset+fragment.w-1u)/1048576u!=bank) {return;}
  } else if(bank!=0u) {return;}
  let reference=fragment.x/128u;
  let assignment=assignments[reference];let instance=source_instances[assignment.x];
  let material_route=route(instance.material_handle);
  if(material_route.w==0u) { return; } // another native execution bin owns it
  let brick=global_brick(cell/512u);
  let h=(brick_directory[brick].high.x-brick_directory[brick].low.x)/8.0;
  var hit=fragment_inputs(triangle,instance,bitcast<vec2f>(numeric.xy),h);
  hit.hash_seed=alpha_hash_instance_seed(identities[assignment.x].x,identities[assignment.x].y);
  if(!finite3(hit.world_dx)||!finite3(hit.object_dx)||!finite3(hit.object_dy)||!finite3(hit.normal)||
      !finite3(vec3f(hit.uv0_dx,0.0))||!finite3(vec3f(hit.uv0_dy,0.0))) {atomicOr(&data[0],1024u);return;}
  gi_vt_invalid=false;
  let rho=world_ray_material(material_route,hit);
  let emissive=world_ray_material_emissive(material_route,hit);
  let mapped=world_ray_material_normal(material_route,hit);
  let shading_normal=fragment_shading_normal(triangle,instance,bitcast<vec2f>(numeric.xy),mapped);
  let model=eengine_instance_current_object_to_world(instance);
  let geometric_normal=normalize(cross((model*vec4f(triangle.p1-triangle.p0,0.0)).xyz,(model*vec4f(triangle.p2-triangle.p0,0.0)).xyz));
  if(gi_vt_invalid) {atomicOr(&data[0],2048u);return;}
  if(!finite3(shading_normal)||!finite3(rho)||!finite3(emissive)||max(max(emissive.x,emissive.y),emissive.z)>65504.0||
      max(max(rho.x,rho.y),rho.z)>65504.0) { atomicOr(&data[0],128u);return; }
  if(atomicLoad(&data[at+6u])!=2u||surface_offset/1048576u==bank) {
    attributes[fragment_material_word(id.x)]=vec4u(pack2x16float(rho.rg),pack2x16float(vec2f(rho.b,emissive.r)),pack2x16float(emissive.gb),0u);
    attributes[fragment_material_word(id.x)+1u]=vec4u(bitcast<vec3u>(hit.position),pack_normal(geometric_normal));
    attributes[fragment_material_word(id.x)+2u]=vec4u(pack_normal(shading_normal),bitcast<u32>(h),0u,0u);
  }
  if(atomicLoad(&data[at+1u])==fragment.x && (atomicLoad(&data[at+6u])!=2u || surface_offset/1048576u==bank)) {
    attributes[cell*4u]=vec4u(pack2x16float(rho.rg),pack2x16float(vec2f(rho.b,0.0)),pack_normal(shading_normal),numeric.z);
    attributes[cell*4u+1u]=vec4u(pack2x16float(emissive.rg),pack2x16float(vec2f(emissive.b,0.0)),reference,fragment.y);
    attributes[cell*4u+2u]=vec4u(assignment.x,params.revisions.x,params.revisions.y,atomicLoad(&data[at+6u]));
    attributes[cell*4u+3u]=bitcast<vec4u>(vec4f(geometric_normal,-dot(geometric_normal,hit.position)));
  }
  if(atomicLoad(&data[at+6u])==2u) {
    // Mark the complete source cluster required by long-lived exact consumers.
    // The asynchronous residency seal reads these flags only after all windows
    // finish; it never controls current-frame GPU work.
    atomicStore(&data[32u + params.offsets.y * 8u + assignment.y], 1u);
    // Scatter reserved one disjoint consecutive range for this fragment.
    for(var side=0u;side<fragment.w;side++) {
      if((surface_offset+side)/1048576u!=bank) {continue;}
      var surface:GiExceptionSurface;
      surface.instance_identity=identities[assignment.x];
      surface.geometry_identity=vec4u(instance.product_table_slot,geometry.generation,instance.geometry_record_index,fragment.y);
      surface.source=vec4u(reference,cell,params.revisions.y,side);
      surface.barycentric=bitcast<vec2f>(numeric.xy);surface.normal=pack_normal(shading_normal*select(1.0,-1.0,side==1u));
      surface.area=bitcast<f32>(numeric.z)*h*h;
      surface.state=vec4u(params.revisions.x,params.revisions.y,0u,id.x);
      attachments[(surface_offset+side)%1048576u]=surface;
    }
  }
  if(atomicLoad(&data[at+6u])!=2u||surface_offset/1048576u==bank) {atomicAdd(&data[3],1u);}
}
@compute @workgroup_size(1)
fn publish() {
  if(atomicLoad(&data[5])!=params.revisions.x) { atomicOr(&data[0],512u); }
  if(atomicLoad(&data[3])!=atomicLoad(&data[1])) { atomicOr(&data[0],256u); }
  if (atomicLoad(&data[0]) == 0u) {
    for (var brick = 0u; brick < params.counts.z; brick++) {
      if (source_rows[global_brick(brick)].state == 2u) {
        source_rows[global_brick(brick)].dirty = 0u;
      }
    }
  }
  atomicStore(&data[4],select(params.revisions.x,0u,atomicLoad(&data[0])!=0u));
}
`;
}
