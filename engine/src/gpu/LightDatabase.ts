import {
  AUTHORED_SKY_LUT_WORDS,
  AUTHORED_SKY_WORDS,
  authoredDirectionalSkyLutWgsl,
  bakeAuthoredDirectionalSkyLut
} from "../material/InternalAuthoredDirectionalSky.js";
/**
 * LightDatabase：负责 GPU 资源、数据上传或 GPU 驱动渲染基础设施。
 */

import {
  ArrayType,
  CodeChunk,
  WGSL_f32,
  WGSL_mat4x4f,
  WGSL_u32,
  WGSL_vec3f,
  WGSL_vec4f,
} from "../core/WebGPUTypes.js";
import { StructType } from "../core/WgslStruct.js";
import { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { DirectionalLight } from "../light/DirectionalLight.js";
import type { Light } from "../light/Light.js";
import { internalQuadraticSmooth, assertInternalLightRadiometryInput, internalAuthoredDirectionalEmitter, assertAuthoredRectGeometry, type AuthoredDirectionalEmitter } from "../light/InternalLightRadiometry.js";
import type { PointLight } from "../light/PointLight.js";
import type { RectAreaLight } from "../light/RectAreaLight.js";
import type { SpotLight } from "../light/SpotLight.js";
import type { SceneLights } from "../scene/Scene.js";
import { GPUDatabase, GPUDatabaseDefinition, type GPUTypedTable } from "./GPUDatabase.js";
import { GpuAuthoredEnvironment } from "./GpuAuthoredEnvironment.js";
import { localLightId } from "./GpuLocalLightWorkAbi.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import { assertDirectionalLightCapacity, MAX_DIRECTIONAL_LIGHTS } from "./LightCapacity.js";
import {
  AMBIENT_FILL_UNIFORM_BYTES,
  AMBIENT_FILL_UNIFORM_WORDS
} from "../shaders/ambient_fill.js";
import { LIGHT_ATTENUATION_WGSL } from "../shaders/light_attenuation.js";

export { assertDirectionalLightCapacity, MAX_DIRECTIONAL_LIGHTS } from "./LightCapacity.js";
export const LIGHT_FLAG_CASTS_SHADOW = 1;
export const LIGHT_FLAG_TWO_SIDED = 2;
export const LIGHT_FLAG_AUTHORED_DIRECTIONAL = 4;
/** Explicit source shadow participation, independent of the current VSM slot. */
export const LIGHT_FLAG_SOURCE_SHADOW = 8;

export type DirectionalLightRecord = {
  direction: ArrayLike<number>;
  color: ArrayLike<number>;
  disk_radius: number;
  flags: number;
  near_clip_distance: number;
  shadow_id: number;
};

export type PointLightRecord = {
  position: ArrayLike<number>;
  color: ArrayLike<number>;
  distance: number;
  radius: number;
  flags: number;
  near_clip_distance: number;
  shadow_id: number;
  quadratic_smooth: number;
};

export type SpotLightRecord = PointLightRecord & {
  direction: ArrayLike<number>;
  coneCos: number;
  penumbraCos: number;
};

export type RectAreaLightRecord = {
  position: ArrayLike<number>;
  direction: ArrayLike<number>;
  right_half: ArrayLike<number>;
  up_half: ArrayLike<number>;
  color: ArrayLike<number>;
  distance: number;
  flags: number;
  near_clip_distance: number;
  shadow_id: number;
  quadratic_smooth: number;
};

export type ShadowSpotRecord = {
  atlas: ArrayLike<number>;
  projection: ArrayLike<number>;
};

export const DIRECTIONAL_LIGHT_RECORD_TYPE = StructType.from(
  {
    direction: WGSL_vec3f,
    color: WGSL_vec3f,
    disk_radius: WGSL_f32,
    flags: WGSL_u32,
    near_clip_distance: WGSL_f32,
    shadow_id: WGSL_u32,
  },
  "GpuSceneManager",
).pack();

export const POINT_LIGHT_RECORD_TYPE = StructType.from(
  {
    position: WGSL_vec3f,
    color: WGSL_vec3f,
    distance: WGSL_f32,
    radius: WGSL_f32,
    flags: WGSL_u32,
    near_clip_distance: WGSL_f32,
    shadow_id: WGSL_u32,
    quadratic_smooth: WGSL_f32,
  },
  "AtlasPacker",
).pack();

export const SPOT_LIGHT_RECORD_TYPE = StructType.from({
  position: WGSL_vec3f,
  direction: WGSL_vec3f,
  color: WGSL_vec3f,
  distance: WGSL_f32,
  radius: WGSL_f32,
  coneCos: WGSL_f32,
  penumbraCos: WGSL_f32,
  flags: WGSL_u32,
  near_clip_distance: WGSL_f32,
  shadow_id: WGSL_u32,
    quadratic_smooth: WGSL_f32,
}).pack();

export const RECT_AREA_LIGHT_RECORD_TYPE = StructType.from({
  position: WGSL_vec3f,
  direction: WGSL_vec3f,
  right_half: WGSL_vec3f,
  up_half: WGSL_vec3f,
  color: WGSL_vec3f,
  distance: WGSL_f32,
  flags: WGSL_u32,
  near_clip_distance: WGSL_f32,
  shadow_id: WGSL_u32,
    quadratic_smooth: WGSL_f32,
}).pack();

export const SHADOW_SPOT_RECORD_TYPE = StructType.from(
  {
    atlas: WGSL_vec4f,
    projection: WGSL_mat4x4f,
  },
  "WgslJavaScriptCompiler",
);

export const SHADOW_DIRECTIONAL_RECORD_TYPE = ArrayType.from(SHADOW_SPOT_RECORD_TYPE, 3);

export const LIGHT_INCIDENT_TYPE = StructType.from(
  {
    direction: WGSL_vec3f,
    color: WGSL_vec3f,
    radius: WGSL_f32,
    distance: WGSL_f32,
  },
  "GpuPrimitiveTypeTable",
).pack();

const BASE_LIGHT_SCHEMA = {
  light_point: POINT_LIGHT_RECORD_TYPE,
  light_directional: DIRECTIONAL_LIGHT_RECORD_TYPE,
  light_spot: SPOT_LIGHT_RECORD_TYPE,
  light_rect_area: RECT_AREA_LIGHT_RECORD_TYPE,
  shadow_point: WGSL_vec4f,
  shadow_spot: SHADOW_SPOT_RECORD_TYPE,
  shadow_directional: SHADOW_DIRECTIONAL_RECORD_TYPE,
};
export const LIGHT_DATABASE_DEFINITION = GPUDatabaseDefinition.from(BASE_LIGHT_SCHEMA);
const AUTHORED_LIGHT_DATABASE_DEFINITION = GPUDatabaseDefinition.from({
  ...BASE_LIGHT_SCHEMA,
  light_rect_directional_profile: ArrayType.from(WGSL_f32, AUTHORED_SKY_WORDS),
  light_rect_directional_lut: ArrayType.from(WGSL_u32, AUTHORED_SKY_LUT_WORDS)
});
const AUTHORED_LIGHT_DESCRIPTOR = AUTHORED_LIGHT_DATABASE_DEFINITION.get("light_rect_directional_profile")!;
const AUTHORED_LIGHT_LUT_DESCRIPTOR = AUTHORED_LIGHT_DATABASE_DEFINITION.get("light_rect_directional_lut")!;

export const POINT_LIGHT_DESCRIPTOR = LIGHT_DATABASE_DEFINITION.get("light_point")!;
export const DIRECTIONAL_LIGHT_DESCRIPTOR = LIGHT_DATABASE_DEFINITION.get("light_directional")!;
export const SPOT_LIGHT_DESCRIPTOR = LIGHT_DATABASE_DEFINITION.get("light_spot")!;
export const RECT_AREA_LIGHT_DESCRIPTOR = LIGHT_DATABASE_DEFINITION.get("light_rect_area")!;
export const SHADOW_POINT_DESCRIPTOR = LIGHT_DATABASE_DEFINITION.get("shadow_point")!;
export const SHADOW_SPOT_DESCRIPTOR = LIGHT_DATABASE_DEFINITION.get("shadow_spot")!;
export const SHADOW_DIRECTIONAL_DESCRIPTOR = LIGHT_DATABASE_DEFINITION.get("shadow_directional")!;

const lightPageAccessChunk = CodeChunk.from(`
fn directional_lights_iteration_mask(database: ptr<storage, array<u32>, read>) -> u32 {
    let page_address = (*database)[${DIRECTIONAL_LIGHT_DESCRIPTOR.page_lookup_address}u];
    if (page_address == ~0u) {
        return 0u;
    }
    return (*database)[page_address + 1u];
}

const POINT_LIGHTS_PAGE_LIMIT: u32 = ${POINT_LIGHT_DESCRIPTOR.page_limit}u;
const POINT_LIGHTS_OCCUPANCY_BITMAP_WORDS: u32 = ${POINT_LIGHT_DESCRIPTOR.occupancy_bitmap_words}u;
const POINT_LIGHTS_ELEMENTS_PER_PAGE: u32 = ${POINT_LIGHT_DESCRIPTOR.elements_per_page}u;

fn point_lights_page_address(database: ptr<storage, array<u32>, read>, page_index: u32) -> u32 {
    return (*database)[page_index + ${POINT_LIGHT_DESCRIPTOR.page_lookup_address}u];
}

fn point_lights_page_bitmap_word(database: ptr<storage, array<u32>, read>, page_address: u32, bitmap_word: u32) -> u32 {
    return (*database)[page_address + 1u + bitmap_word];
}

fn point_lights_slot_to_index(page_index: u32, slot: u32) -> u32 {
    return page_index * ${POINT_LIGHT_DESCRIPTOR.elements_per_page}u + slot;
}

const SPOT_LIGHTS_PAGE_LIMIT: u32 = ${SPOT_LIGHT_DESCRIPTOR.page_limit}u;
const SPOT_LIGHTS_OCCUPANCY_BITMAP_WORDS: u32 = ${SPOT_LIGHT_DESCRIPTOR.occupancy_bitmap_words}u;
const SPOT_LIGHTS_ELEMENTS_PER_PAGE: u32 = ${SPOT_LIGHT_DESCRIPTOR.elements_per_page}u;

fn spot_lights_page_address(database: ptr<storage, array<u32>, read>, page_index: u32) -> u32 {
    return (*database)[page_index + ${SPOT_LIGHT_DESCRIPTOR.page_lookup_address}u];
}

fn spot_lights_page_bitmap_word(database: ptr<storage, array<u32>, read>, page_address: u32, bitmap_word: u32) -> u32 {
    return (*database)[page_address + 1u + bitmap_word];
}

fn spot_lights_slot_to_index(page_index: u32, slot: u32) -> u32 {
    return page_index * ${SPOT_LIGHT_DESCRIPTOR.elements_per_page}u + slot;
}

const RECT_AREA_LIGHTS_PAGE_LIMIT: u32 = ${RECT_AREA_LIGHT_DESCRIPTOR.page_limit}u;
const RECT_AREA_LIGHTS_OCCUPANCY_BITMAP_WORDS: u32 = ${RECT_AREA_LIGHT_DESCRIPTOR.occupancy_bitmap_words}u;
const RECT_AREA_LIGHTS_ELEMENTS_PER_PAGE: u32 = ${RECT_AREA_LIGHT_DESCRIPTOR.elements_per_page}u;

fn rect_area_lights_page_address(database: ptr<storage, array<u32>, read>, page_index: u32) -> u32 {
    return (*database)[page_index + ${RECT_AREA_LIGHT_DESCRIPTOR.page_lookup_address}u];
}

fn rect_area_lights_page_bitmap_word(database: ptr<storage, array<u32>, read>, page_address: u32, bitmap_word: u32) -> u32 {
    return (*database)[page_address + 1u + bitmap_word];
}

fn rect_area_lights_slot_to_index(page_index: u32, slot: u32) -> u32 {
    return page_index * ${RECT_AREA_LIGHT_DESCRIPTOR.elements_per_page}u + slot;
}
`);

const lightIncidentChunk = CodeChunk.from(
  `
${LIGHT_ATTENUATION_WGSL}

fn authored_light_hash(v:u32)->u32 {
    let state=v*747796405u+2891336453u;
    let word=((state>>((state>>28u)+4u))^state)*277803737u;
    return (word>>22u)^word;
}
fn authored_light_sample_xi(pixel:vec2u,frame:u32,tuple:u32)->vec2f {
    let h=authored_light_hash(pixel.x^authored_light_hash(pixel.y)^authored_light_hash(frame)^authored_light_hash(tuple));
    return vec2f(f32(h>>8u),f32(authored_light_hash(h^0xa511e9b3u)>>8u))*(1.0/16777216.0);
}
fn authored_rect_needs_sample(light:${RECT_AREA_LIGHT_RECORD_TYPE.wgsl_ref})->bool{
    return (light.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u)!=0u || light.quadratic_smooth>0.0;
}
${authoredDirectionalSkyLutWgsl()}

fn authored_rect_le(database:ptr<storage,array<u32>,read>,slot:u32,light:${RECT_AREA_LIGHT_RECORD_TYPE.wgsl_ref},wo:vec3f)->vec3f{
    if ((light.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u)==0u) { return light.color; }
    let lookup=${AUTHORED_LIGHT_DESCRIPTOR.page_lookup_address}u+slot/${AUTHORED_LIGHT_DESCRIPTOR.elements_per_page}u;
    if(lookup>=arrayLength(database)){return vec3f(0.0);}
    let page=(*database)[lookup];
    if(page==0xffffffffu){return vec3f(0.0);}
    let base=page+${AUTHORED_LIGHT_DESCRIPTOR.page_header_words}u+slot%${AUTHORED_LIGHT_DESCRIPTOR.elements_per_page}u*${AUTHORED_SKY_WORDS}u;
    if(base+${AUTHORED_SKY_WORDS}u>arrayLength(database)){return vec3f(0.0);}
    return ee_authored_sky_le(database,base,wo,-light.direction,select(1.0,0.0,dot(wo,light.direction)>0.0));
}

fn authored_rect_lut_base(database: ptr<storage, array<u32>, read>, slot: u32) -> u32 {
    let lookup = ${AUTHORED_LIGHT_LUT_DESCRIPTOR.page_lookup_address}u + slot / ${AUTHORED_LIGHT_LUT_DESCRIPTOR.elements_per_page}u;
    if (lookup >= arrayLength(database)) {
        return 0xffffffffu;
    }
    let page = (*database)[lookup];
    if (page == 0xffffffffu) {
        return 0xffffffffu;
    }
    let base = page + ${AUTHORED_LIGHT_LUT_DESCRIPTOR.page_header_words}u + (slot % ${AUTHORED_LIGHT_LUT_DESCRIPTOR.elements_per_page}u) * ${AUTHORED_SKY_LUT_WORDS}u;
    if (base + ${AUTHORED_SKY_LUT_WORDS}u > arrayLength(database)) {
        return 0xffffffffu;
    }
    return base;
}

fn authored_rect_le_fast(database: ptr<storage, array<u32>, read>, slot: u32, light: ${RECT_AREA_LIGHT_RECORD_TYPE.wgsl_ref}, wo: vec3f) -> vec3f {
    if ((light.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) == 0u) {
        return light.color;
    }
    let base = authored_rect_lut_base(database, slot);
    if (base == 0xffffffffu) {
        return vec3f(0.0);
    }
    return ee_authored_sky_lut_le(database, base, wo, -light.direction, select(1.0, 0.0, dot(wo, light.direction) > 0.0));
}

fn get_directional_light_info(light: ${DIRECTIONAL_LIGHT_RECORD_TYPE.wgsl_ref}) -> ${LIGHT_INCIDENT_TYPE.wgsl_ref} {
    var incident: ${LIGHT_INCIDENT_TYPE.wgsl_ref};
    incident.color = light.color;
    incident.direction = -light.direction;
    incident.radius = light.disk_radius;
    incident.distance = 1.496e11;
    return incident;
}

fn get_point_light_info(
    light: ${POINT_LIGHT_RECORD_TYPE.wgsl_ref},
    position_ws: vec3<f32>,
) -> ${LIGHT_INCIDENT_TYPE.wgsl_ref} {
    let to_light = light.position - position_ws;
    var incident: ${LIGHT_INCIDENT_TYPE.wgsl_ref};
    let dist2 = dot(to_light, to_light);
    if (light.distance > 0.0 && light.distance < 1.0e18) {
        let bound = light.radius + light.distance;
        if (dist2 >= bound * bound) {
            incident.color = vec3<f32>(0.0);
            return incident;
        }
    }
    let center_distance = sqrt(dist2);
    // At the emitter center there is no incident direction; keep the BRDF finite.
    incident.direction = to_light / max(center_distance, 1.0e-7);
    let attenuation =
        light_sphere_distance_attenuation(center_distance, light.radius, light.distance) *
        light_quadratic_smooth_factor(dist2, light.quadratic_smooth);
    incident.color = light.color * attenuation;
    incident.radius = light.radius / max(center_distance, max(light.radius, 1.0e-2));
    incident.distance = max(0.0, center_distance - light.radius);
    return incident;
}

fn get_spot_light_info(
    light: ${SPOT_LIGHT_RECORD_TYPE.wgsl_ref},
    position_ws: vec3<f32>,
) -> ${LIGHT_INCIDENT_TYPE.wgsl_ref} {
    var incident: ${LIGHT_INCIDENT_TYPE.wgsl_ref};
    let to_light = light.position - position_ws;
    let dist2 = dot(to_light, to_light);
    if (light.distance > 0.0 && light.distance < 1.0e18) {
        let bound = light.radius + light.distance;
        if (dist2 >= bound * bound) {
            incident.color = vec3<f32>(0.0);
            return incident;
        }
    }
    let center_distance = sqrt(dist2);
    incident.direction = to_light / max(center_distance, 1.0e-7);
    incident.distance = center_distance;
    incident.radius = light.radius / max(center_distance, max(light.radius, 1.0e-2));
    let angle_cos = dot(incident.direction, -light.direction);
    let spot_attenuation = light_get_sphere_spot_attenuation(light.coneCos, light.penumbraCos, angle_cos, incident.radius);
    if (spot_attenuation > 0.0) {
        incident.color = light.color * spot_attenuation;
        incident.color *=
            light_sphere_distance_attenuation(center_distance, light.radius, light.distance) *
            light_quadratic_smooth_factor(dist2, light.quadratic_smooth);
    } else {
        incident.color = vec3(0.0);
    }
    return incident;
}

fn authored_rect_sample_incident(database:ptr<storage,array<u32>,read>,slot:u32,src:${RECT_AREA_LIGHT_RECORD_TYPE.wgsl_ref},pos:vec3f,xi:vec2f)->${LIGHT_INCIDENT_TYPE.wgsl_ref}{
 var result:${LIGHT_INCIDENT_TYPE.wgsl_ref};result.color=vec3f(0.0);result.direction=vec3f(0.0,1.0,0.0);result.radius=0.0;result.distance=0.0;
 let q=src.position+src.right_half*(xi.x*2.0-1.0)+src.up_half*(xi.y*2.0-1.0);let delta=q-pos;let d2=dot(delta,delta);
 if(d2<=1e-12){return result;}
 let d=sqrt(d2);let wi=delta/d;let c=dot(-wi,src.direction);
 let cosine=select(max(c,0.0),abs(c),(src.flags & ${LIGHT_FLAG_TWO_SIDED}u)!=0u);
 if(cosine<=0.0){return result;}
 let area=4.0*length(src.right_half)*length(src.up_half);
 // Existing uniform area proposal, with physical source radiance on q.
 let pdf=d2/max(area*cosine,1.0e-12);
 var window=1.0;if(src.distance>0.0 && src.distance<1e18){
  // Rect range is a receiver-to-emitting-surface law, independent of which
  // rectangle point the actual directional sample chose.
  let rel=pos-src.position;
  let u=clamp(dot(rel,src.right_half)/max(dot(src.right_half,src.right_half),1e-12),-1.0,1.0);
  let v=clamp(dot(rel,src.up_half)/max(dot(src.up_half,src.up_half),1e-12),-1.0,1.0);
  let dc=src.position+src.right_half*u+src.up_half*v-pos;
  let ratio=dot(dc,dc)/(src.distance*src.distance);let w=max(0.0,1.0-ratio*ratio);window=w*w;
 }
 result.direction=wi;result.distance=d;
 result.color=authored_rect_le(database,slot,src,-wi)*(window*light_quadratic_smooth_factor(d2,src.quadratic_smooth)/pdf);
 return result;
}
// R3 exact finite-source option for an independently authored directional
// BRDF that cannot be convolved with the legacy center-light approximation.
// Preserve ordinary lighting's nearest emitting surface range, and never
// double-apply distance or angular normalization to the finite sphere sample.
fn finite_sphere_receiver_window(centerDistance:f32,radius:f32,range:f32)->f32 {
 return light_finite_sphere_surface_window(centerDistance,radius,range);
}
fn sample_finite_point_incident(src:${POINT_LIGHT_RECORD_TYPE.wgsl_ref},pos:vec3f,xi:vec2f)->${LIGHT_INCIDENT_TYPE.wgsl_ref}{
 let radius=max(src.radius,0.0);let centerDistance=length(src.position-pos);
 var inc:${LIGHT_INCIDENT_TYPE.wgsl_ref};inc.color=vec3f(0.0);inc.direction=vec3f(0.0,1.0,0.0);inc.distance=0.0;inc.radius=0.0;
 // Point intensity is outward spherical radiant intensity I; the one-sided
 // emitter Le=I/(pi*r^2) has no inward contribution to an interior receiver.
 if(src.quadratic_smooth<=0.0 && radius>0.0 && centerDistance<=radius){return inc;}
 let q=ee_sample_authored_sphere(pos,src.position,radius,xi);if(!q.valid){return inc;}
 inc.direction=q.direction;inc.distance=sqrt(q.distance_sq);
 inc.color=light_finite_sphere_sample_incident(q,centerDistance,src.color,radius,src.distance,src.quadratic_smooth);
 return inc;
}
fn sample_finite_spot_incident(src:${SPOT_LIGHT_RECORD_TYPE.wgsl_ref},pos:vec3f,xi:vec2f)->${LIGHT_INCIDENT_TYPE.wgsl_ref}{
 let radius=max(src.radius,0.0);let centerDistance=length(src.position-pos);
 var inc:${LIGHT_INCIDENT_TYPE.wgsl_ref};inc.color=vec3f(0.0);inc.direction=vec3f(0.0,1.0,0.0);inc.distance=0.0;inc.radius=0.0;
 if(src.quadratic_smooth<=0.0 && radius>0.0 && centerDistance<=radius){return inc;}
 let q=ee_sample_authored_sphere(pos,src.position,radius,xi);if(!q.valid){return inc;}
 inc.direction=q.direction;inc.distance=sqrt(q.distance_sq);
 let cone=light_get_spot_attenuation(src.coneCos,src.penumbraCos,dot(-q.direction,src.direction));
 inc.color=light_finite_sphere_sample_incident(q,centerDistance,src.color,radius,src.distance,src.quadratic_smooth)*cone;
 return inc;
}
fn authored_point_sample_incident(src:${POINT_LIGHT_RECORD_TYPE.wgsl_ref},pos:vec3f,xi:vec2f)->${LIGHT_INCIDENT_TYPE.wgsl_ref}{
 if(src.quadratic_smooth<=0.0){return get_point_light_info(src,pos);}
 return sample_finite_point_incident(src,pos,xi);
}
fn authored_spot_sample_incident(src:${SPOT_LIGHT_RECORD_TYPE.wgsl_ref},pos:vec3f,xi:vec2f)->${LIGHT_INCIDENT_TYPE.wgsl_ref}{
 if(src.quadratic_smooth<=0.0){return get_spot_light_info(src,pos);}
 return sample_finite_spot_incident(src,pos,xi);
}
fn get_directional_light_info_by_index(database: ptr<storage, array<u32>>, index: u32) -> ${LIGHT_INCIDENT_TYPE.wgsl_ref} {
    let light = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    return get_directional_light_info(light);
}

fn get_point_light_info_by_index(database: ptr<storage, array<u32>>, index: u32, position_ws: vec3<f32>) -> ${LIGHT_INCIDENT_TYPE.wgsl_ref} {
    let light = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    return get_point_light_info(light, position_ws);
}

fn get_spot_light_info_by_index(database: ptr<storage, array<u32>>, index: u32, position_ws: vec3<f32>) -> ${LIGHT_INCIDENT_TYPE.wgsl_ref} {
    let light = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    return get_spot_light_info(light, position_ws);
}
`,
  [
    DIRECTIONAL_LIGHT_DESCRIPTOR.chunk_read,
    POINT_LIGHT_DESCRIPTOR.chunk_read,
    SPOT_LIGHT_DESCRIPTOR.chunk_read,
    RECT_AREA_LIGHT_DESCRIPTOR.chunk_read,
    LIGHT_INCIDENT_TYPE.declaration_chunk,
  ],
);

const lightSamplingChunk = CodeChunk.from(
  `
struct SampledLightRecord {
    distance: f32,
    direction: vec3<f32>,
    pdf: f32,
    emission: vec3<f32>,
};

fn light_sample_build_orthonormal_matrix_n(normal: vec3<f32>) -> mat3x3<f32> {
    var tangent: vec3<f32>;
    var bitangent: vec3<f32>;
    if (normal.z < 0.0) {
        let inverse = 1.0 / (1.0 - normal.z);
        let cross_term = normal.x * normal.y * inverse;
        tangent = vec3(
            1.0 - normal.x * normal.x * inverse,
            -cross_term,
            normal.x
        );
        bitangent = vec3(
            cross_term,
            normal.y * normal.y * inverse - 1.0,
            -normal.y
        );
    } else {
        let inverse = 1.0 / (1.0 + normal.z);
        let cross_term = -normal.x * normal.y * inverse;
        tangent = vec3(
            1.0 - normal.x * normal.x * inverse,
            cross_term,
            -normal.x
        );
        bitangent = vec3(
            cross_term,
            1.0 - normal.y * normal.y * inverse,
            -normal.y
        );
    }
    return mat3x3(tangent, bitangent, normal);
}

fn light_sample_cone_direction(
    direction: vec3<f32>,
    aperture: f32,
    random_value: vec2<f32>
) -> vec3<f32> {
    let angle = random_value.x * (3.1415926535897932384626433832795 * 2.0);
    let radius = sqrt(random_value.y);
    let x = radius * cos(angle) * aperture;
    let y = radius * sin(angle) * aperture;
    let basis = light_sample_build_orthonormal_matrix_n(direction);
    return normalize(basis[2] + basis[0] * x + basis[1] * y);
}

fn light_sample_sphere_volume(random_value: vec3<f32>) -> vec3<f32> {
    let angle = (3.1415926535897932384626433832795 * 2.0) * random_value.x;
    let height = random_value.y * 2.0 - 1.0;
    let radius = pow(random_value.z, 1.0 / 3.0);
    let ring = sqrt(max(0.0, 1.0 - height * height));
    return vec3(
        radius * ring * cos(angle),
        radius * ring * sin(angle),
        radius * height
    );
}

fn light_sample_hash_vec2_to_vec3(random_value: vec2<f32>) -> vec3<f32> {
    let packed = vec2<u32>(random_value * 16777215.0);
    let x = packed.x & 0xffffu;
    let y = ((packed.x >> 16u) & 0xffu) | ((packed.y & 0xffu) << 8u);
    let z = (packed.y >> 8u) & 0xffffu;
    return vec3(
        f32(x) / 65535.0,
        f32(y) / 65535.0,
        f32(z) / 65535.0
    );
}

fn sample_directional_light_record(
    database: ptr<storage, array<u32>>,
    index: u32,
    position: vec3<f32>,
    random_value: vec2<f32>
) -> SampledLightRecord {
    let light = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    let sampled_direction = light_sample_cone_direction(
        -light.direction,
        light.disk_radius,
        random_value
    );
    var result: SampledLightRecord;
    result.distance = 3.402823466e+38;
    result.direction = sampled_direction;
    result.pdf = 1.0;
    result.emission = light.color;
    return result;
}

fn sample_point_light_record(
    database: ptr<storage, array<u32>>,
    index: u32,
    position: vec3<f32>,
    random_value: vec2<f32>
) -> SampledLightRecord {
    let light = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    let sample_position = light.position +
        light_sample_sphere_volume(light_sample_hash_vec2_to_vec3(random_value)) * light.radius;
    let sampled_vector = sample_position - position;
    let center_distance = length(light.position - position);
    let ray_distance = max(0.0, center_distance - light.near_clip_distance);
    let attenuation = light_sphere_distance_attenuation(
        center_distance,
        light.radius,
        light.distance
    );
    var result: SampledLightRecord;
    result.distance = ray_distance;
    result.direction = normalize(sampled_vector);
    result.pdf = 1.0;
    result.emission = light.color * attenuation * light_quadratic_smooth_factor(dot(sampled_vector, sampled_vector), light.quadratic_smooth);
    return result;
}

fn sample_spot_light_record(
    database: ptr<storage, array<u32>>,
    index: u32,
    position: vec3<f32>,
    random_value: vec2<f32>
) -> SampledLightRecord {
    let light = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    let sample_position = light.position +
        light_sample_sphere_volume(light_sample_hash_vec2_to_vec3(random_value)) * light.radius;
    let sampled_vector = sample_position - position;
    let center_vector = light.position - position;
    let center_distance = length(center_vector);
    let ray_distance = max(0.0, center_distance - light.near_clip_distance);
    let angle_cos = dot(normalize(center_vector), -light.direction);
    var attenuation = light_get_spot_attenuation(
        light.coneCos,
        light.penumbraCos,
        angle_cos
    );
    attenuation *= light_sphere_distance_attenuation(
        center_distance,
        light.radius,
        light.distance
    );
    var result: SampledLightRecord;
    result.distance = ray_distance;
    result.direction = normalize(sampled_vector);
    result.pdf = 1.0;
    result.emission = light.color * attenuation * light_quadratic_smooth_factor(dot(sampled_vector, sampled_vector), light.quadratic_smooth);
    return result;
}
`,
  [
    lightIncidentChunk,
    DIRECTIONAL_LIGHT_DESCRIPTOR.chunk_read,
    POINT_LIGHT_DESCRIPTOR.chunk_read,
    SPOT_LIGHT_DESCRIPTOR.chunk_read,
  ],
);

const pathTracingLightImportanceChunk = CodeChunk.from(
  `
fn path_light_importance_directional(
    database: ptr<storage, array<u32>>,
    index: u32,
    position: vec3<f32>,
    normal: vec3<f32>
) -> f32 {
    let light = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    let cosine = max(0.0, dot(normal, -light.direction));
    return rgb_to_luminance(light.color) * cosine;
}

fn path_light_importance_point(
    database: ptr<storage, array<u32>>,
    index: u32,
    position: vec3<f32>,
    normal: vec3<f32>
) -> f32 {
    let light = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    let to_light = light.position - position;
    let center_distance = length(to_light);
    let surface_distance = max(0.0, center_distance - light.radius);
    if (light.distance > 0.0 && surface_distance >= light.distance) {
        return 0.0;
    }
    let direction = to_light / max(center_distance, 1e-7);
    let cosine = max(0.0, dot(normal, direction));
    if (cosine <= 0.0) {
        return 0.0;
    }
    let attenuation = light_sphere_distance_attenuation(
        center_distance,
        light.radius,
        light.distance
    );
    return rgb_to_luminance(light.color) * attenuation * cosine;
}

fn path_light_importance_spot(
    database: ptr<storage, array<u32>>,
    index: u32,
    position: vec3<f32>,
    normal: vec3<f32>
) -> f32 {
    let light = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(database, index);
    let to_light = light.position - position;
    let center_distance = length(to_light);
    let surface_distance = max(0.0, center_distance - light.radius);
    if (light.distance > 0.0 && surface_distance >= light.distance) {
        return 0.0;
    }
    let direction = to_light / max(center_distance, 1e-7);
    let cosine = max(0.0, dot(normal, direction));
    if (cosine <= 0.0) {
        return 0.0;
    }
    let angle_cos = dot(direction, -light.direction);
    let spot = light_get_spot_attenuation(
        light.coneCos,
        light.penumbraCos,
        angle_cos
    );
    if (spot <= 0.0) {
        return 0.0;
    }
    let attenuation = light_sphere_distance_attenuation(
        center_distance,
        light.radius,
        light.distance
    );
    return rgb_to_luminance(light.color) * attenuation * spot * cosine;
}
`,
  [
    DIRECTIONAL_LIGHT_DESCRIPTOR.chunk_read,
    POINT_LIGHT_DESCRIPTOR.chunk_read,
    SPOT_LIGHT_DESCRIPTOR.chunk_read,
    lightIncidentChunk,
  ],
);

export const LIGHT_DATABASE_READ_CHUNK = CodeChunk.from("", [lightPageAccessChunk, lightIncidentChunk]);
export const LIGHT_DATABASE_READ_WGSL = LIGHT_DATABASE_READ_CHUNK.compile().text;
export const LIGHT_DATABASE_SAMPLE_WGSL = CodeChunk.from("", [
  LIGHT_DATABASE_READ_CHUNK,
  lightSamplingChunk,
]).compile().text;
export const LIGHT_DATABASE_PATH_TRACING_WGSL = CodeChunk.from("", [
  LIGHT_DATABASE_READ_CHUNK,
  lightSamplingChunk,
  pathTracingLightImportanceChunk,
]).compile().text;

function lightFlags(castsShadow: boolean): number {
  return castsShadow ? LIGHT_FLAG_CASTS_SHADOW : 0;
}

function hasShadow(light: Light): boolean {
  const shadowId = light._gpu_shadowmap_id;
  return light.casts_shadow && shadowId !== undefined && shadowId >= 0;
}

function writeLightColor(out: Float32Array, light: Light): Float32Array {
  out[0] = light.color.r * light.intensity;
  out[1] = light.color.g * light.intensity;
  out[2] = light.color.b * light.intensity;
  return out;
}

const directionalDirectionScratch = new Float32Array(3);
const directionalColorScratch = new Float32Array(3);
const pointPositionScratch = new Float32Array(3);
const pointColorScratch = new Float32Array(3);
const spotPositionScratch = new Float32Array(3);
const spotDirectionScratch = new Float32Array(3);
const spotColorScratch = new Float32Array(3);
const rectPositionScratch = new Float32Array(3);
const rectDirectionScratch = new Float32Array(3);
const rectRightHalfScratch = new Float32Array(3);
const rectUpHalfScratch = new Float32Array(3);
const rectColorScratch = new Float32Array(3);

export function packDirectionalLightRecord(light: DirectionalLight): DirectionalLightRecord {
  const direction = light.forward;
  directionalDirectionScratch[0] = direction.x;
  directionalDirectionScratch[1] = direction.y;
  directionalDirectionScratch[2] = direction.z;
  writeLightColor(directionalColorScratch, light);
  const castsShadow = hasShadow(light);
  return {
    direction: directionalDirectionScratch,
    color: directionalColorScratch,
    disk_radius: light.radius,
    flags: lightFlags(castsShadow),
    near_clip_distance: light.near_clip_distance,
    shadow_id: castsShadow ? light._gpu_shadowmap_id : 0,
  };
}

export function packPointLightRecord(light: PointLight): PointLightRecord {
  const world = light.worldMatrix;
  pointPositionScratch[0] = world[12]!;
  pointPositionScratch[1] = world[13]!;
  pointPositionScratch[2] = world[14]!;
  writeLightColor(pointColorScratch, light);
  const smooth=internalQuadraticSmooth(light);
  const castsShadow = smooth>0?light.casts_shadow:hasShadow(light);
  return {
    position: pointPositionScratch,
    color: pointColorScratch,
    distance: light.distance,
    radius: light.radius,
    flags: lightFlags(castsShadow) | (light.casts_shadow ? LIGHT_FLAG_SOURCE_SHADOW : 0),
    near_clip_distance: light.near_clip_distance,
    shadow_id: castsShadow && hasShadow(light) ? light._gpu_shadowmap_id : smooth>0?0xffffffff:0,
    quadratic_smooth: smooth,
  };
}

export function packSpotLightRecord(light: SpotLight): SpotLightRecord {
  const world = light.worldMatrix;
  const direction = light.forward;
  spotPositionScratch[0] = world[12]!;
  spotPositionScratch[1] = world[13]!;
  spotPositionScratch[2] = world[14]!;
  spotDirectionScratch[0] = direction.x;
  spotDirectionScratch[1] = direction.y;
  spotDirectionScratch[2] = direction.z;
  writeLightColor(spotColorScratch, light);
  const smooth=internalQuadraticSmooth(light);
  const castsShadow = smooth>0?light.casts_shadow:hasShadow(light);
  return {
    position: spotPositionScratch,
    direction: spotDirectionScratch,
    color: spotColorScratch,
    distance: light.distance,
    radius: light.radius,
    coneCos: Math.cos(light.angle),
    penumbraCos: Math.cos(light.angle * (1 - light.penumbra)),
    flags: lightFlags(castsShadow) | (light.casts_shadow ? LIGHT_FLAG_SOURCE_SHADOW : 0),
    near_clip_distance: light.near_clip_distance,
    shadow_id: castsShadow && hasShadow(light) ? light._gpu_shadowmap_id : smooth>0?0xffffffff:0,
    quadratic_smooth: smooth,
  };
}

export function packRectAreaLightRecord(light: RectAreaLight): RectAreaLightRecord {
  const world = light.worldMatrix;
  rectPositionScratch[0] = world[12]!;
  rectPositionScratch[1] = world[13]!;
  rectPositionScratch[2] = world[14]!;

  // Emission normal = normalized +Z column (matching SpotLight.forward).
  let dx = world[8]!;
  let dy = world[9]!;
  let dz = world[10]!;
  const dLen = Math.hypot(dx, dy, dz);
  if (dLen > 1e-6) {
    dx /= dLen;
    dy /= dLen;
    dz /= dLen;
  } else {
    dx = 0;
    dy = -1;
    dz = 0;
  }
  rectDirectionScratch[0] = dx;
  rectDirectionScratch[1] = dy;
  rectDirectionScratch[2] = dz;

  // Orthonormalize local +X right axis against emission normal, then up = cross(dir, right).
  let rx = world[0]!;
  let ry = world[1]!;
  let rz = world[2]!;
  const rDotD = rx * dx + ry * dy + rz * dz;
  rx -= dx * rDotD;
  ry -= dy * rDotD;
  rz -= dz * rDotD;
  let rLen = Math.hypot(rx, ry, rz);
  if (rLen <= 1e-6) {
    if (Math.abs(dx) < 0.9) {
      rx = 1 - dx * dx;
      ry = -dx * dy;
      rz = -dx * dz;
    } else {
      rx = -dy * dx;
      ry = 1 - dy * dy;
      rz = -dy * dz;
    }
    rLen = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= rLen;
  ry /= rLen;
  rz /= rLen;

  const ux = dy * rz - dz * ry;
  const uy = dz * rx - dx * rz;
  const uz = dx * ry - dy * rx;

  const halfWidth = Math.max(1e-4, light.width * 0.5);
  const halfHeight = Math.max(1e-4, light.height * 0.5);
  rectRightHalfScratch[0] = rx * halfWidth;
  rectRightHalfScratch[1] = ry * halfWidth;
  rectRightHalfScratch[2] = rz * halfWidth;
  rectUpHalfScratch[0] = ux * halfHeight;
  rectUpHalfScratch[1] = uy * halfHeight;
  rectUpHalfScratch[2] = uz * halfHeight;

  // Convert total radiant flux (intensity) into uniform Lambertian surface radiance L = Phi / (pi * sides * A).
  writeLightColor(rectColorScratch, light);
  const area = 4 * halfWidth * halfHeight;
  const sides = light.twoSided ? 2 : 1;
  const invPiArea = 1 / (Math.PI * sides * area);
  rectColorScratch[0] = rectColorScratch[0]! * invPiArea;
  rectColorScratch[1] = rectColorScratch[1]! * invPiArea;
  rectColorScratch[2] = rectColorScratch[2]! * invPiArea;

  const hasVsm = hasShadow(light);
  // Card H2 Pillar 2: RectAreaLight shadows bypass Local VSM (158 deg fake pinhole retired) and
  // route directly to Heitz GGX VNDF split-lobe MegaLightsV2 + inline Merged-CWBVH-8.
  const castsShadow = light.casts_shadow;
  const authored=internalAuthoredDirectionalEmitter(light);
  if(authored){
    if(light.twoSided)throw new Error("Authored directional rect requires its actual one-sided geometry");
    assertAuthoredRectGeometry(light,rectPositionScratch,rectDirectionScratch,rectRightHalfScratch,rectUpHalfScratch);
  }
  const flags = lightFlags(castsShadow) | (castsShadow ? LIGHT_FLAG_SOURCE_SHADOW : 0) | (light.twoSided ? LIGHT_FLAG_TWO_SIDED : 0) | (authored ? LIGHT_FLAG_AUTHORED_DIRECTIONAL : 0);
  return {
    position: rectPositionScratch,
    direction: rectDirectionScratch,
    right_half: rectRightHalfScratch,
    up_half: rectUpHalfScratch,
    color: rectColorScratch,
    distance: light.distance,
    flags,
    near_clip_distance: light.near_clip_distance,
    shadow_id: hasVsm ? light._gpu_shadowmap_id : 0xffffffff,
    quadratic_smooth: internalQuadraticSmooth(light),
  };
}

export class GPULightCollection {
  readonly source: SceneLights;
  readonly database: GPUDatabase;

  readonly authoredIbl: GpuAuthoredEnvironment;
  private readonly device: GPUDevice;
  private readonly ambientFillBuffer: GPUBuffer;
  private readonly ambientFillWords = new Uint32Array(AMBIENT_FILL_UNIFORM_WORDS);
  private lastSourceVersion = -1;
  private lightingRevision = 0;
  private topologyRevision = 0;
  private lastTopologySignature = "";
  private activeShadowedRectAreaCount = 0;
  private activeUnshadowedRectAreaCount = 0;
  private shadowedAuthoredRadiometry = false;
  private authoredSourceRadiometry = false;
  private shadowedLocalSources = false;
  private armedShadowedSpotSources = false;
  /** Actual positive published SpotLights with armed shadow flag; no shadow-disabled work. */
  get hasArmedShadowedSpotSources(): boolean { return this.armedShadowedSpotSources; }
  get hasShadowedLocalSources(): boolean { return this.shadowedLocalSources; }
  get hasShadowedAuthoredRadiometry(): boolean { return this.shadowedAuthoredRadiometry; }
  /** True only for admitted local sources requiring actual source sampling. */
  get hasAuthoredSourceRadiometry(): boolean { return this.authoredSourceRadiometry; }
  private readonly publishingCommands = new WeakSet<GPUCommandContext>();
  get publicationRevision(): number {
    return this.lightingRevision;
  }
  /** Increments only when active light topology/slot mapping or active slot owner changes (preserves ReSTIR history on intensity/position edits). */
  get publicationTopologyRevision(): number {
    return this.topologyRevision;
  }
  get ambientFillUniform(): GPUBuffer {
    return this.ambientFillBuffer;
  }
  get ambientFillCount(): number {
    return 0;
  }
  get hasAmbientFill(): boolean {
    return false;
  }
  get hasShadowedRectAreaLights(): boolean {
    return this.activeShadowedRectAreaCount > 0;
  }
  get activeShadowedRectAreaLightCount(): number {
    return this.activeShadowedRectAreaCount;
  }
  get hasUnshadowedRectAreaLights(): boolean {
    return this.activeUnshadowedRectAreaCount > 0;
  }
  get hasPunctualLocalLights(): boolean {
    return this.activeLocalIds.length > this.activeShadowedRectAreaCount + this.activeUnshadowedRectAreaCount;
  }
  private previousPointCount = 0;
  private previousSpotCount = 0;
  private previousRectAreaCount = 0;
  private previousDirectionalCount = 0;
  private authoredSlots = new Map<number,AuthoredDirectionalEmitter>();
  get hasPublishedAuthoredRectSources():boolean {return this.authoredSlots.size!==0;}
  /** Exact authored source metadata belonging to the current typed table publication. */
  getPublishedAuthoredRect(slot:number):{readonly emitter:AuthoredDirectionalEmitter;readonly words:readonly number[]}|undefined {
    const emitter=this.authoredSlots.get(slot);if(!emitter)return undefined;
    const words=(this.database.get("light_rect_directional_profile") as GPUTypedTable<readonly number[]>|undefined)?.get(slot);
    if(!words||words.length!==AUTHORED_SKY_WORDS)throw new Error("Missing active authored typed source profile");
    return {emitter,words};
  }
  private readonly hasAuthoredProfileTable: boolean;
  private activeLocalIds: Uint32Array = new Uint32Array(0);

  /** Staged DB local-light tuples with positive packed radiance; zero-intensity lights are skipped. */
  get activeLocalLightIds(): Uint32Array {
    return this.activeLocalIds;
  }

  constructor(graphics: GraphicsContext, source: SceneLights) {
    const device = graphics.device;
    if (device === null) {
      throw new Error("GPULightCollection: GraphicsContext has no device");
    }
    this.device = device;
    this.source = source;
    this.hasAuthoredProfileTable=source.elements.some(light=>internalAuthoredDirectionalEmitter(light)!==undefined);
    this.database = new GPUDatabase({
      device,
      definition: this.hasAuthoredProfileTable?AUTHORED_LIGHT_DATABASE_DEFINITION:LIGHT_DATABASE_DEFINITION,
    });
    this.ambientFillBuffer = device.createBuffer({
      label: "Lights/retired AmbientFill neutral binding",
      size: AMBIENT_FILL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    // Fixed legacy transparent binding is neutral; no per-frame fold or upload.
    device.queue.writeBuffer(this.ambientFillBuffer, 0, this.ambientFillWords);
    this.authoredIbl = new GpuAuthoredEnvironment(graphics);
  }

  get buffer_data(): GPUBuffer {
    return this.database.buffer;
  }
  get gpu_memory_usage(): number {
    return this.authoredIbl.allocatedBytes + this.database.gpu_memory_usage + AMBIENT_FILL_UNIFORM_BYTES;
  }

  get pointLights(): GPUTypedTable<PointLightRecord> {
    return this.database.get("light_point") as GPUTypedTable<PointLightRecord>;
  }

  get spotLights(): GPUTypedTable<SpotLightRecord> {
    return this.database.get("light_spot") as GPUTypedTable<SpotLightRecord>;
  }

  get rectAreaLights(): GPUTypedTable<RectAreaLightRecord> {
    return this.database.get("light_rect_area") as GPUTypedTable<RectAreaLightRecord>;
  }

  get directionalLights(): GPUTypedTable<DirectionalLightRecord> {
    return this.database.get("light_directional") as GPUTypedTable<DirectionalLightRecord>;
  }

  get shadowPoints(): GPUTypedTable<ArrayLike<number>> {
    return this.database.get("shadow_point") as GPUTypedTable<ArrayLike<number>>;
  }

  get shadowSpots(): GPUTypedTable<ShadowSpotRecord> {
    return this.database.get("shadow_spot") as GPUTypedTable<ShadowSpotRecord>;
  }

  get shadowDirectionals(): GPUTypedTable<ShadowSpotRecord[]> {
    return this.database.get("shadow_directional") as GPUTypedTable<ShadowSpotRecord[]>;
  }

  update(command: GPUCommandContext, sceneChanged = false, authoredEnvironment = true): boolean {
    const environmentChanged =
      !authoredEnvironment || this.source.environment === undefined
        ? false
        : this.authoredIbl.record(command, this.source.environment);
    if (!sceneChanged && this.lastSourceVersion === this.source.version) {
      return environmentChanged;
    }
    this.build(command);
    return true;
  }

  build(command: GPUCommandContext): void {
    // Directional authored shadows remain owned by Physical Sun VSM;
    // Point and Spot shadow IDs are owned and assigned by LocalVsmDirector.
    for (const light of this.source.elements) {
      assertInternalLightRadiometryInput(light);
      if (hasShadow(light) && (light as DirectionalLight).isDirectionalLight) {
        throw new Error(
          `Unsupported authored shadow reference for ${light.type}: ${light._gpu_shadowmap_id}`,
        );
      }
    }
    const previousRevision = this.lightingRevision;
    const previousTopologyRevision = this.topologyRevision;
    const previousTopologySignature = this.lastTopologySignature;
    const previousShadowedRectAreaCount = this.activeShadowedRectAreaCount;
    const previousUnshadowedRectAreaCount = this.activeUnshadowedRectAreaCount;
    const previousShadowedAuthoredRadiometry = this.shadowedAuthoredRadiometry;
    const previousAuthoredSourceRadiometry = this.authoredSourceRadiometry;
    const previousShadowedLocalSources = this.shadowedLocalSources;
    const previousArmedShadowedSpotSources=this.armedShadowedSpotSources;
    const previousSourceVersion = this.lastSourceVersion;
    const previousCounts = [
      this.previousPointCount,
      this.previousSpotCount,
      this.previousRectAreaCount,
      this.previousDirectionalCount,
    ] as const;
    const previousActiveLocalIds = this.activeLocalIds;
    const previousAuthoredSlots=this.authoredSlots;
    this.lightingRevision = (this.lightingRevision + 1) >>> 0;
    if (!this.publishingCommands.has(command)) {
      this.publishingCommands.add(command);
      command.onAborted.addOne(() => {
        this.lightingRevision = previousRevision;
        this.topologyRevision = previousTopologyRevision;
        this.lastTopologySignature = previousTopologySignature;
        this.activeShadowedRectAreaCount = previousShadowedRectAreaCount;
        this.activeUnshadowedRectAreaCount = previousUnshadowedRectAreaCount;
        this.shadowedAuthoredRadiometry = previousShadowedAuthoredRadiometry;
        this.authoredSourceRadiometry = previousAuthoredSourceRadiometry;
        this.shadowedLocalSources = previousShadowedLocalSources;
        this.armedShadowedSpotSources=previousArmedShadowedSpotSources;
        this.lastSourceVersion = previousSourceVersion;
        [
          this.previousPointCount,
          this.previousSpotCount,
          this.previousRectAreaCount,
          this.previousDirectionalCount,
        ] = previousCounts;
        this.activeLocalIds = previousActiveLocalIds;
        this.authoredSlots=previousAuthoredSlots;
        this.publishingCommands.delete(command);
      });
      command.onFinished.addOne(() => this.publishingCommands.delete(command));
    }
    const pointTable = this.pointLights;
    const spotTable = this.spotLights;
    const rectAreaTable = this.rectAreaLights;
    const authoredTable = this.hasAuthoredProfileTable
      ? (this.database.get("light_rect_directional_profile") as GPUTypedTable<readonly number[]>)
      : null;
    const authoredLutTable = this.hasAuthoredProfileTable
      ? (this.database.get("light_rect_directional_lut") as GPUTypedTable<ArrayLike<number>>)
      : null;
    const nextAuthoredSlots=new Map<number,AuthoredDirectionalEmitter>();
    const directionalTable = this.directionalLights;
    const lights = this.source.elements;
    let pointCount = 0;
    let spotCount = 0;
    let rectAreaCount = 0;
    let directionalCount = 0;
    const activePointIds: number[] = [];
    const activeSpotIds: number[] = [];
    const activeRectAreaIds: number[] = [];
    let shadowedRectAreaCount = 0;
    let shadowedLocalSources=false;
    let armedShadowedSpotSources=false;
    let shadowedAuthoredRadiometry=false;
    let authoredSourceRadiometry=false;
    const pointIdentities: number[] = [];
    const spotIdentities: number[] = [];
    const rectIdentities: number[] = [];
    const directionalIdentities: number[] = [];
    const sourceRouteSemantics: string[]=[];

    let requestedDirectionalCount = 0;
    for (const light of lights) {
      if ((light as DirectionalLight).isDirectionalLight === true) {
        requestedDirectionalCount++;
      }
    }
    assertDirectionalLightCapacity(requestedDirectionalCount);

    for (const light of lights) {
      if ((light as PointLight).isPointLight === true) {
        const slot = pointCount++;
        pointIdentities.push(light.id);
        const record = packPointLightRecord(light as PointLight);
        pointTable.set(slot, record);
        if (record.color[0]! > 0 || record.color[1]! > 0 || record.color[2]! > 0) {
          activePointIds.push(localLightId(slot, 0));
          sourceRouteSemantics.push([localLightId(slot,0),record.flags,record.shadow_id,Number(record.quadratic_smooth>0),Number(record.radius>0)].join("/"));
          authoredSourceRadiometry ||= record.quadratic_smooth>0;
          shadowedLocalSources ||= light.casts_shadow;
          shadowedAuthoredRadiometry ||= light.casts_shadow && record.quadratic_smooth>0;
        }
      } else if ((light as DirectionalLight).isDirectionalLight === true) {
        directionalIdentities.push(light.id);
        directionalTable.set(directionalCount++, packDirectionalLightRecord(light as DirectionalLight));
      } else if ((light as SpotLight).isSpotLight === true) {
        const slot = spotCount++;
        spotIdentities.push(light.id);
        const record = packSpotLightRecord(light as SpotLight);
        spotTable.set(slot, record);
        if (record.color[0]! > 0 || record.color[1]! > 0 || record.color[2]! > 0) {
          activeSpotIds.push(localLightId(slot, 1));
          sourceRouteSemantics.push([localLightId(slot,1),record.flags,record.shadow_id,Number(record.quadratic_smooth>0),Number(record.radius>0)].join("/"));
          armedShadowedSpotSources ||= (record.flags & LIGHT_FLAG_CASTS_SHADOW)!==0;
          authoredSourceRadiometry ||= record.quadratic_smooth>0;
          shadowedLocalSources ||= light.casts_shadow;
          shadowedAuthoredRadiometry ||= light.casts_shadow && record.quadratic_smooth>0;
        }
      } else if ((light as RectAreaLight).isRectAreaLight === true) {
        const rectLight = light as RectAreaLight;
        const record = packRectAreaLightRecord(rectLight);
        const hasRadiance = record.color[0]! > 0 || record.color[1]! > 0 || record.color[2]! > 0;
        // A Rect has one physical record independent of role, rank and other lights.
        // The old first-four analytical fold changed both model and participation.
        const slot = rectAreaCount++;
        rectIdentities.push(light.id);
        const authored=internalAuthoredDirectionalEmitter(rectLight);
        if (authored) {
          if (!authoredTable || !authoredLutTable) {
            throw new Error("Authored emitter must be admitted before creation of its actual light database");
          }
          authoredTable.set(slot, authored.profile.words);
          authoredLutTable.set(slot, bakeAuthoredDirectionalSkyLut(authored.profile));
          nextAuthoredSlots.set(slot, authored);
        }
        rectAreaTable.set(slot, record);
        if (hasRadiance) {
          activeRectAreaIds.push(localLightId(slot, 2));
          sourceRouteSemantics.push([localLightId(slot,2),record.flags,Number(record.quadratic_smooth>0),Number(authored!==undefined)].join("/"));
          authoredSourceRadiometry ||= record.quadratic_smooth>0 || authored!==undefined;
          shadowedLocalSources ||= light.casts_shadow;
          shadowedAuthoredRadiometry ||= light.casts_shadow && (record.quadratic_smooth>0 || authored!==undefined);
          if ((record.flags & LIGHT_FLAG_CASTS_SHADOW) !== 0) {
            shadowedRectAreaCount++;
          }
        }
      }
    }

    const nextActiveIds = new Uint32Array(
      activePointIds.length + activeSpotIds.length + activeRectAreaIds.length,
    );
    for (let i = 0; i < activePointIds.length; i++) {
      nextActiveIds[i] = activePointIds[i]!;
    }
    const spotOffset = activePointIds.length;
    for (let i = 0; i < activeSpotIds.length; i++) {
      nextActiveIds[spotOffset + i] = activeSpotIds[i]!;
    }
    const rectOffset = spotOffset + activeSpotIds.length;
    for (let i = 0; i < activeRectAreaIds.length; i++) {
      nextActiveIds[rectOffset + i] = activeRectAreaIds[i]!;
    }
    this.activeLocalIds = nextActiveIds;
    this.shadowedAuthoredRadiometry = shadowedAuthoredRadiometry;
    this.authoredSourceRadiometry = authoredSourceRadiometry;
    this.shadowedLocalSources = shadowedLocalSources;
    this.armedShadowedSpotSources=armedShadowedSpotSources;
    this.activeShadowedRectAreaCount = shadowedRectAreaCount;
    this.activeUnshadowedRectAreaCount = activeRectAreaIds.length - shadowedRectAreaCount;

    // Slots are the GPU addressing ABI, not stable scene identities. A same-count
    // replacement or same-kind reorder invalidates reservoirs carrying old slots.
    // Continuous edits retain the owner. A discrete authored/visibility route
    // change alters the actual estimator domain even at identical source ID.
    const nextTopologySig = [pointIdentities, spotIdentities, rectIdentities,
      directionalIdentities, nextActiveIds,sourceRouteSemantics.sort()].map(ids => ids.join(",")).join(":");
    if (nextTopologySig !== this.lastTopologySignature) {
      this.lastTopologySignature = nextTopologySig;
      this.topologyRevision = (this.topologyRevision + 1) >>> 0;
    }

    for (let i = pointCount; i < this.previousPointCount; i++) {
      pointTable.remove(i);
    }
    for (let i = spotCount; i < this.previousSpotCount; i++) {
      spotTable.remove(i);
    }
    for (let i = rectAreaCount; i < this.previousRectAreaCount; i++) {
      rectAreaTable.remove(i);
    }
    for (let i = directionalCount; i < this.previousDirectionalCount; i++) {
      directionalTable.remove(i);
    }

    if (authoredTable) {
      for (const slot of this.authoredSlots.keys()) {
        if (!nextAuthoredSlots.has(slot)) {
          authoredTable.remove(slot);
          authoredLutTable?.remove(slot);
        }
      }
    }
    this.authoredSlots=nextAuthoredSlots;
    this.previousPointCount = pointCount;
    this.previousSpotCount = spotCount;
    this.previousRectAreaCount = rectAreaCount;
    this.previousDirectionalCount = directionalCount;
    this.database.update(command, true);
    this.lastSourceVersion = this.source.version;
  }

  destroy(): void {
    this.database.destroy();
    this.ambientFillBuffer.destroy();
    this.authoredIbl.destroy();
  }
}
