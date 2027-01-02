/**
 * Godot HDDAGI (MIT), 404787a6a: region / 4^3 block / 64-bit voxel
 * hierarchy; adapted to a sparse whole-world hash and an additional exact
 * conservative 4^3 micro-occupancy mask per present coarse cell.
 * https://github.com/godotengine/godot/blob/404787a6a/servers/rendering/renderer_rd/shaders/environment/hddagi_integrate.glsl
 * Godot copyright (c) 2014-present Godot Engine contributors,
 * (c) 2007-2014 Juan Linietsky, Ariel Manzur.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a
 * copy of this software and associated documentation files (the "Software"),
 * to deal in the Software without restriction, including without limitation
 * the rights to use, copy, modify, merge, publish, distribute, sublicense,
 * and/or sell copies of the Software, and to permit persons to whom the
 * Software is furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included
 * in all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
 * OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 * THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 * The traversal uses absolute floating-point plane times rather than Godot's
 * quantized fixed-point ray directions so small nonzero axes remain supported.
 */
export const HDDA_REGION_WORDS = 20;
export const HDDA_REGION_BYTES = 80;
export const HDDA_MICRO_WORDS = 4;
export const HDDA_MICRO_BYTES = 16;
export const HDDA_DOMAIN_BYTES = 48;

export const HDDA_SPARSE_GEOMETRY_WGSL = /* wgsl */`
const HDDA_CLEAR: u32 = 0u;
const HDDA_OCCUPIED: u32 = 1u;
const HDDA_UNKNOWN: u32 = 2u;
const HDDA_OUTSIDE: u32 = 3u;
const HDDA_NONE: u32 = 0xffffffffu;
const HDDA_REGION_VALID: u32 = 1u;
const HDDA_REGION_OVERFLOW: u32 = 2u;
const HDDA_FAR: f32 = 1.0e30;
const HDDA_REGION_WORDS: u32 = 20u;

struct HddaDomain {
    originCell: vec4f,       // xyz lower world origin, w coarse cell width
    regionDimensions: vec4u, // xyz number of 8^3 coarse-cell regions
    control: vec4u,          // x any incomplete hash publication, other reserved
}
struct HddaTraceResult {
    positionT: vec4f, // world intersection position and ray t
    cell: vec4u, // status, compact coarse index, 0..63 micro index, oriented entry face
    normal: vec4f, // entry face xyz (+X,-X,+Y,-Y,+Z,-Z), micro width w
}
fn hdda_hash(value: u32) -> u32 {
    var v = value;
    v = (v ^ (v >> 16u)) * 0x7feb352du;
    v = (v ^ (v >> 15u)) * 0x846ca68bu;
    return v ^ (v >> 16u);
}
fn hdda_region_key(region: vec3u, dimensions: vec3u) -> u32 {
    return 1u + region.x + dimensions.x * (region.y + dimensions.y * region.z);
}
fn hdda_bit_coord(c: vec3u) -> u32 {
    return c.x + 4u * c.y + 16u * c.z;
}
fn hdda_block_coord(c: vec3u) -> u32 {
    return c.x + 2u * c.y + 4u * c.z;
}
fn hdda_mask_bit(mask: vec2u, bit: u32) -> bool {
    return (mask[bit >> 5u] & (1u << (bit & 31u))) != 0u;
}
fn hdda_mask_rank(mask: vec2u, bit: u32) -> u32 {
    let low = (1u << (bit & 31u)) - 1u;
    if bit < 32u { return countOneBits(mask.x & low); }
    return countOneBits(mask.x) + countOneBits(mask.y & low);
}
fn hdda_finite(v: vec3f) -> bool { return all(abs(v) < vec3f(HDDA_FAR)); }
fn hdda_face_normal(face: u32) -> vec3f {
    let axis = face >> 1u;
    let s = select(1.0, -1.0, (face & 1u) != 0u);
    return vec3f(select(0.0,s,axis==0u),select(0.0,s,axis==1u),select(0.0,s,axis==2u));
}

// Construct every boundary from the same absolute lattice, avoiding relative
// marching drift. Half-open directed membership selects the forward cell on
// a plane; nonzero directions are never quantized to zero.
fn hdda_plane(origin: f32, width: f32, index: i32) -> f32 {
    return origin + f32(index) * width;
}
fn hdda_directed_cell(p: vec3f, gridOrigin: vec3f, width: f32,
                      o: vec3f, d: vec3f, t: f32) -> vec3i {
    var cell = vec3i(floor((p - gridOrigin) / width));
    for (var a=0u; a<3u; a++) {
        if d[a] == 0.0 { continue; }
        let lower = (hdda_plane(gridOrigin[a],width,cell[a]) - o[a]) / d[a];
        let upper = (hdda_plane(gridOrigin[a],width,cell[a]+1) - o[a]) / d[a];
        if d[a] > 0.0 {
            if t >= upper { cell[a]++; }
            else if t < lower { cell[a]--; }
        } else {
            if t >= lower { cell[a]--; }
            else if t < upper { cell[a]++; }
        }
    }
    return cell;
}
fn hdda_cell_is_consistent(cell: vec3i, gridOrigin: vec3f, width: f32,
                          o: vec3f, d: vec3f, t: f32) -> bool {
    for (var a=0u; a<3u; a++) {
        let lo = hdda_plane(gridOrigin[a],width,cell[a]);
        let hi = hdda_plane(gridOrigin[a],width,cell[a]+1);
        if !(hi>lo) { return false; }
        if d[a] == 0.0 {
            if !(o[a]>=lo && o[a]<hi) { return false; }
        } else {
            let a0=(lo-o[a])/d[a];
            let a1=(hi-o[a])/d[a];
            if !(t>=min(a0,a1) && t<max(a0,a1)) { return false; }
        }
    }
    return true;
}
fn hdda_exit(cell: vec3i, levelWidth: i32, gridOrigin: vec3f, microWidth: f32,
             o: vec3f, d: vec3f) -> f32 {
    let base = (cell / vec3i(levelWidth)) * vec3i(levelWidth);
    var t = HDDA_FAR;
    for (var a=0u; a<3u; a++) {
        if d[a]==0.0 { continue; }
        let index=select(base[a],base[a]+levelWidth,d[a]>0.0);
        t=min(t,(hdda_plane(gridOrigin[a],microWidth,index)-o[a])/d[a]);
    }
    return t;
}
// An exact single entering plane provides the voxel face. Interior starts
// and edge/corner intersections retain ambiguous face=6, not invented Ng.
fn hdda_entry_face(cell: vec3i, gridOrigin: vec3f, width: f32,
                   o: vec3f, d: vec3f, t: f32) -> u32 {
    var face=6u; var count=0u;
    for (var a=0u; a<3u; a++) {
        if d[a]==0.0 { continue; }
        let index=select(cell[a]+1,cell[a],d[a]>0.0);
        let enter=(hdda_plane(gridOrigin[a],width,index)-o[a])/d[a];
        if enter==t {
            face=2u*a+select(0u,1u,d[a]>0.0);
            count++;
        }
    }
    return select(6u,face,count==1u);
}
fn hdda_result(o:vec3f,d:vec3f,t:f32,status:u32,slot:u32,micro:u32,face:u32,width:f32)->HddaTraceResult {
    return HddaTraceResult(vec4f(o+d*t,t),vec4u(status,slot,micro,face),vec4f(hdda_face_normal(face),width));
}
`;

/** Bind read-only region hash keys, region records and compact micro records. */
export function hddaSparseGeometryBindingsWgsl(group: number, firstBinding: number): string {
    return /* wgsl */`
@group(${group}) @binding(${firstBinding}) var<storage,read> hdda_keys:array<u32>;
@group(${group}) @binding(${firstBinding+1}) var<storage,read> hdda_regions:array<u32>;
@group(${group}) @binding(${firstBinding+2}) var<storage,read> hdda_micro:array<vec4u>;

// Returns hash index or HDDA_NONE. A malformed/saturated/overflowed table
// is a distinct unknown (second word=1), never empty space.
fn hdda_find_region(domain:HddaDomain,key:u32)->vec2u {
    let capacity=arrayLength(&hdda_keys);
    if capacity==0u || (capacity&(capacity-1u))!=0u || capacity>arrayLength(&hdda_regions)/HDDA_REGION_WORDS || key==0u {
        return vec2u(HDDA_NONE,1u);
    }
    var slot=hdda_hash(key)&(capacity-1u);
    for(var probe=0u;probe<capacity;probe++){
        let resident=hdda_keys[slot];
        if resident==key {return vec2u(slot,0u);}
        if resident==0u {return vec2u(HDDA_NONE,select(0u,1u,domain.control.x!=0u));}
        slot=(slot+1u)&(capacity-1u);
    }
    return vec2u(HDDA_NONE,1u);
}

// The packed rank traverses the same bit order as the actual compact builder.
// Coarse bits include both solid and unknown micro coverage.
fn hdda_coarse_slot(base:u32,block:u32,bit:u32,mask:vec2u)->u32 {
    var rank=hdda_mask_rank(mask,bit);
    for(var i=0u;i<block;i++){
        rank+=countOneBits(hdda_regions[base+2u*i])+countOneBits(hdda_regions[base+2u*i+1u]);
    }
    let first=hdda_regions[base+16u];
    if first>=arrayLength(&hdda_micro)||rank>=arrayLength(&hdda_micro)-first {return HDDA_NONE;}
    return first+rank;
}

// True finite-interval geometry visibility. CLEAR is possible only for an
// entirely covered, known interval. OUTSIDE and UNKNOWN need caller policy.
fn hdda_trace(domain:HddaDomain,o:vec3f,d:vec3f,tMin:f32,tMax:f32)->HddaTraceResult {
    if (domain.control.x&1u)!=0u {return hdda_result(o,d,0.0,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,domain.originCell.w*0.25);}
    let origin=domain.originCell.xyz;
    let width=domain.originCell.w*0.25;
    let dimensions=domain.regionDimensions.xyz;
    if !hdda_finite(origin)||!hdda_finite(o)||!hdda_finite(d)||
       !(dot(d,d)>0.0)||!(width>0.0&&width<HDDA_FAR)||
       !(tMin>=0.0&&tMax>=tMin&&tMax<HDDA_FAR)||
       any(dimensions==vec3u(0u))||any(dimensions>vec3u(1048576u))||
       dimensions.x>0xfffffffeu/dimensions.y||
       dimensions.x*dimensions.y>0xfffffffeu/dimensions.z {
        return hdda_result(o,d,0.0,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);
    }
    let extent=vec3i(dimensions*32u);
    var t=tMin;
    var currentKey=0u;
    var regionOffset=HDDA_NONE;
    var currentBlock=HDDA_NONE;
    var currentMask=vec2u(0u);
    var currentCoarseBit=HDDA_NONE;
    var coarseSlot=HDDA_NONE;
    var microMask=vec4u(0u);
    // Each iteration advances by an entire *proved-empty* hierarchy cell or
    // terminates. The safety bound cannot change unknown into clear.
    for(var iter=0u;iter<8192u;iter++){
        if t>=tMax {return hdda_result(o,d,t,HDDA_CLEAR,HDDA_NONE,HDDA_NONE,6u,width);}
        let point=o+d*t;
        let q=(point-origin)/width;
        // Protect float-to-int conversion (and half-open boundary corrections).
        if !hdda_finite(q)||any(abs(q)>vec3f(1.0e8)) {
            return hdda_result(o,d,t,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);
        }
        let cell=hdda_directed_cell(point,origin,width,o,d,t);
        if any(cell<vec3i(0))||any(cell>=extent) {
            return hdda_result(o,d,t,HDDA_OUTSIDE,HDDA_NONE,HDDA_NONE,6u,width);
        }
        if !hdda_cell_is_consistent(cell,origin,width,o,d,t) {
            return hdda_result(o,d,t,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);
        }
        let u=vec3u(cell);
        let key=hdda_region_key(u>>vec3u(5u),dimensions);
        if key!=currentKey {
            currentKey=key; currentBlock=HDDA_NONE; currentCoarseBit=HDDA_NONE;
            let found=hdda_find_region(domain,key);
            if found.y!=0u {return hdda_result(o,d,t,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);}
            regionOffset=HDDA_NONE;
            if found.x!=HDDA_NONE {
                regionOffset=found.x*HDDA_REGION_WORDS;
                let flags=hdda_regions[regionOffset+17u];
                if (flags&HDDA_REGION_VALID)==0u||(flags&HDDA_REGION_OVERFLOW)!=0u {
                    return hdda_result(o,d,t,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);
                }
            }
        }
        var stepWidth=32; // absent region => entire 8^3 coarse cells are empty
        if regionOffset!=HDDA_NONE {
            let block=hdda_block_coord((u>>vec3u(4u))&vec3u(1u));
            if block!=currentBlock {
                currentBlock=block;
                currentMask=vec2u(hdda_regions[regionOffset+block*2u],hdda_regions[regionOffset+block*2u+1u]);
                currentCoarseBit=HDDA_NONE;
            }
            stepWidth=16; // no coarse coverage in this 4^3 block
            if any(currentMask!=vec2u(0u)){
                let coarseBit=hdda_bit_coord((u>>vec3u(2u))&vec3u(3u));
                stepWidth=4;
                if hdda_mask_bit(currentMask,coarseBit) {
                    if coarseBit!=currentCoarseBit {
                        currentCoarseBit=coarseBit;
                        coarseSlot=hdda_coarse_slot(regionOffset,block,coarseBit,currentMask);
                        if coarseSlot==HDDA_NONE {
                            return hdda_result(o,d,t,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);
                        }
                        microMask=hdda_micro[coarseSlot];
                        if all(microMask==vec4u(0u)) {
                            // Coarse occupancy without its micro payload is
                            // inconsistent publication; never promote to air.
                            return hdda_result(o,d,t,HDDA_UNKNOWN,coarseSlot,HDDA_NONE,6u,width);
                        }
                    }
                    let microBit=hdda_bit_coord(u&vec3u(3u));
                    let unknown=hdda_mask_bit(microMask.zw,microBit);
                    let solid=hdda_mask_bit(microMask.xy,microBit);
                    if unknown||solid {
                        let face=hdda_entry_face(cell,origin,width,o,d,t);
                        return hdda_result(o,d,t,select(HDDA_OCCUPIED,HDDA_UNKNOWN,unknown),coarseSlot,microBit,face,width);
                    }
                    stepWidth=1;
                }
            }
        }
        let next=min(tMax,hdda_exit(cell,stepWidth,origin,width,o,d));
        if !(next>t) {return hdda_result(o,d,t,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);}
        t=next;
    }
    return hdda_result(o,d,t,HDDA_UNKNOWN,HDDA_NONE,HDDA_NONE,6u,width);
}
`;
}
