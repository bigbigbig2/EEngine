import {
  GPU_INSTANCE_RECORD_WGSL,
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_FLAGS
} from "../../gpu/GpuInstanceAbi.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm_foliage_wpo.js";

export const VSM_CASTER_SNAPSHOT_BYTES = GPU_INSTANCE_RECORD_STRIDE + 32;
export const VSM_CASTER_BOUNDS_CONSTANT_BYTES = 144;
export const VSM_CASTER_DAMAGE_RECORD_BYTES = 48;
export const VSM_CASTER_DAMAGE_HEADER_BYTES = 16;
/** Per asset-reference influence record: min xyz, revision, max xyz, flags. */
export const VSM_RESIDENCY_INFLUENCE_WORDS = 8;

// One damage per changed instance. Full identities live in the snapshot,
// independently of motion history and main-view visibility.
export const VSM_CASTER_DAMAGE_WGSL = /* wgsl */ `
struct CasterDamage {
  old_xy: vec4f,
  new_xy: vec4f,
  caster_enabled: vec4u,
}
struct CasterDamages {
  count: atomic<u32>,
  invalid: atomic<u32>,
  all_dirty: atomic<u32>,
  dirty_slots: atomic<u32>,
  records: array<CasterDamage>,
}
`;

/** Change-frame only. Complete caster bounds, snapshot comparison and damage,
 * then separate reduction publication; no cross-workgroup barrier. */
export const VSM_DEPTH_BOUNDS_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${VSM_CASTER_DAMAGE_WGSL}
${VSM_WPO_WEIGHT_WGSL}
struct BoundsConstants {
  light_view: mat4x4f,
  domain: vec4u, // work count, current count, group count, reset depth
  control: vec4u, // invalidate MASK, Product header count, rebuild depth range, remap snapshots
  wpo_origin_dist: vec4f, // xyz: wpo origin, w: wpo disable distance (0 = disabled)
  wpo_params: vec4f, // x: wind max displacement, y: fade ratio, z: separateStaticDynamic (0/1), w: wind ticked (0/1)
  depth_policy: vec4f, // x: min depth quantum (prevents repeated mid-streaming all_dirty nukes), yzw: reserved
}
struct CasterSnapshot {
  instance: EEngineInstanceRecord,
  source: vec4u,
  wpo: vec4u, // x: is_wpo (0/1), y: f32bits(wind_pad), z: reserved, w: reserved
}
struct LightBounds {
  xy: vec4f,
  z: vec2f,
  valid: u32,
  caster_enabled: u32,
  guarded_minimum: f32,
}
@group(0) @binding(0) var<uniform> constants: BoundsConstants;
@group(0) @binding(8) var<storage, read> active_slots: array<u32>;
@group(0) @binding(1) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read_write> scratch: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> depth_range: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> snapshots: array<CasterSnapshot>;
@group(0) @binding(5) var<storage, read> sources: array<u32>;
@group(0) @binding(6) var<storage, read_write> damages: CasterDamages;
@group(0) @binding(7) var<storage, read> influences: array<u32>;
@group(0) @binding(9) var<storage, read> previous_snapshots: array<CasterSnapshot>;
@group(0) @binding(10) var<storage, read> prior_ordinals: array<u32>;
var<workgroup> partial: array<vec4f, 64>;
var<workgroup> partial_xy: array<vec4f, 64>;

/** Global asset-reference index this instance's source stamp lives at. */
fn source_index(instance: EEngineInstanceRecord) -> u32 {
  if (!eengine_instance_virtual_geometry(instance)) { return 0xffffffffu; }
  let slot = instance.product_table_slot;
  if (slot >= constants.control.y || slot * 4u + 3u >= arrayLength(&sources)) { return 0xffffffffu; }
  let at = slot * 4u;
  let generation = sources[at];
  let begin = sources[at + 1u];
  let offset = sources[at + 2u];
  let count = sources[at + 3u];
  let asset = instance.geometry_record_index;
  if (generation != eengine_instance_geometry_generation(instance) || asset < begin || asset - begin >= count) {
    return 0xffffffffu;
  }
  let index = offset + asset - begin;
  if (index >= arrayLength(&sources)) { return 0xffffffffu; }
  return index;
}
fn source_stamp(instance: EEngineInstanceRecord) -> vec4u {
  let index = source_index(instance);
  if (index == 0xffffffffu) { return vec4u(0u); }
  return vec4u(sources[instance.product_table_slot * 4u], sources[index],
    instance.product_table_slot, instance.geometry_record_index);
}
fn light_bounds_of(instance: EEngineInstanceRecord, minimum: vec3f, maximum: vec3f) -> LightBounds {
  var bound = LightBounds(vec4f(0.0), vec2f(0.0), 1u, 0u, -1e20);
  let transform = constants.light_view * eengine_instance_current_object_to_world(instance);
  let center = (minimum + maximum) * 0.5;
  let half_extent = (maximum - minimum) * 0.5;
  let light_center = (transform * vec4f(center, 1.0)).xyz;
  // Exact affine support, including shear and negative/nonuniform scale.
  let radius = abs(transform[0].xyz) * half_extent.x +
    abs(transform[1].xyz) * half_extent.y + abs(transform[2].xyz) * half_extent.z;
  if (!all(maximum >= minimum) || !all(abs(minimum) < vec3f(1e19)) ||
      !all(abs(maximum) < vec3f(1e19)) || !all(abs(light_center) + abs(radius) < vec3f(1e19))) {
    bound.valid = 0u;
    return bound;
  }
  bound.xy = vec4f(light_center.xy - radius.xy, light_center.xy + radius.xy);
  bound.z = vec2f(light_center.z - radius.z, light_center.z + radius.z);
  let local_magnitude = abs(center) + half_extent;
  let object_to_world = eengine_instance_current_object_to_world(instance);
  let world_magnitude = abs(object_to_world[0].xyz) * local_magnitude.x +
    abs(object_to_world[1].xyz) * local_magnitude.y + abs(object_to_world[2].xyz) * local_magnitude.z +
    abs(object_to_world[3].xyz);
  let magnitude_z = dot(abs(vec3f(constants.light_view[0].z, constants.light_view[1].z, constants.light_view[2].z)), world_magnitude) + abs(constants.light_view[3].z);
  if magnitude_z < 1e19 {
    bound.guarded_minimum = bound.z.x - (magnitude_z + 1.0) * 0.000008;
  }
  return bound;
}
fn light_bounds_padded(instance: EEngineInstanceRecord, wind_pad: f32) -> LightBounds {
  if (!eengine_instance_active(instance) || (instance.flags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) == 0u ||
      (instance.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
    return LightBounds(vec4f(0.0), vec2f(0.0), 1u, 0u, -1e20);
  }
  var bound = light_bounds_of(instance, instance.bounds_min.xyz, instance.bounds_max.xyz);
  if (bound.valid != 0u && wind_pad > 0.0) {
    let pad_x = length(vec3f(constants.light_view[0].x, constants.light_view[1].x, constants.light_view[2].x)) * wind_pad;
    let pad_y = length(vec3f(constants.light_view[0].y, constants.light_view[1].y, constants.light_view[2].y)) * wind_pad;
    let pad_z = length(vec3f(constants.light_view[0].z, constants.light_view[1].z, constants.light_view[2].z)) * wind_pad;
    bound.xy += vec4f(-pad_x, -pad_y, pad_x, pad_y);
    bound.z += vec2f(-pad_z, pad_z);
    bound.guarded_minimum -= pad_z;
  }
  bound.caster_enabled = 1u;
  return bound;
}
/** Proven changed light-space XY for a residency change, or a zero/empty span
 * when the refine relation could not be proven and whole-instance damage must
 * stay in force. Word 7 stores the Product generation, so an influence can only
 * match the same Product generation and content revision as the source stamp. */
fn residency_influence_bounds(instance: EEngineInstanceRecord, index: u32, stamp: vec4u) -> LightBounds {
  let unknown = LightBounds(vec4f(0.0), vec2f(0.0), 0u, 0u, -1e20);
  if (index == 0xffffffffu) { return unknown; }
  let base = index * ${VSM_RESIDENCY_INFLUENCE_WORDS}u;
  if (base + ${VSM_RESIDENCY_INFLUENCE_WORDS}u > arrayLength(&influences)) { return unknown; }
  if (influences[base + 7u] != stamp.x || influences[base + 3u] != stamp.y) { return unknown; }
  let minimum = vec3f(bitcast<f32>(influences[base]), bitcast<f32>(influences[base + 1u]),
    bitcast<f32>(influences[base + 2u]));
  let maximum = vec3f(bitcast<f32>(influences[base + 4u]), bitcast<f32>(influences[base + 5u]),
    bitcast<f32>(influences[base + 6u]));
  return light_bounds_of(instance, minimum, maximum);
}
fn caster_changed(a: EEngineInstanceRecord, b: EEngineInstanceRecord) -> bool {
  let mask = ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.AlphaTested | GPU_INSTANCE_FLAGS.DoubleSided | GPU_INSTANCE_FLAGS.Transparent | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.GeometryPending | GPU_INSTANCE_FLAGS.WindAnimated}u;
  let masked = ((a.flags | b.flags) & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
  let windy = ((a.flags | b.flags) & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u;
  return (a.flags & mask) != (b.flags & mask) || a.geometry_record_index != b.geometry_record_index ||
    eengine_instance_geometry_generation(a) != eengine_instance_geometry_generation(b) ||
    a.product_table_slot != b.product_table_slot || a.instance_lifetime_generation != b.instance_lifetime_generation ||
    a.dynamic_revision != b.dynamic_revision || any(a.bounds_min.xyz != b.bounds_min.xyz) ||
    any(a.bounds_max.xyz != b.bounds_max.xyz) || any(a.current_affine_0 != b.current_affine_0) ||
    any(a.current_affine_1 != b.current_affine_1) || any(a.current_affine_2 != b.current_affine_2) ||
    (windy && eengine_instance_wind_params_bits(a) != eengine_instance_wind_params_bits(b)) ||
    (masked && (a.material_handle != b.material_handle || constants.control.x != 0u));
}
fn combine(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(min(a.x, b.x), max(a.y, b.y), a.z + b.z, a.w + b.w);
}
fn reduce(lane: u32) {
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride /= 2u) {
    if (lane < stride) {
      partial[lane] = combine(partial[lane], partial[lane + stride]);
      partial_xy[lane] = vec4f(min(partial_xy[lane].xy, partial_xy[lane + stride].xy),
        max(partial_xy[lane].zw, partial_xy[lane + stride].zw));
    }
    workgroupBarrier();
  }
}
@compute @workgroup_size(64)
fn instance_bounds(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  var bounds = vec4f(1e20, -1e20, 0.0, 0.0);
  var bounds_xy = vec4f(1e20, 1e20, -1e20, -1e20);
  if (id.x < constants.domain.x) {
    let has_current = id.x < constants.domain.y;
    var instance: EEngineInstanceRecord;
    var slot_valid = true;
    if (has_current) {
      let slot = active_slots[id.x];
      slot_valid = slot < arrayLength(&instances) && id.x < arrayLength(&snapshots);
      if (slot_valid) {
        instance = instances[slot];
      }
    }
    if (!slot_valid) {
      bounds.z = 1.0;
      atomicOr(&damages.invalid, 1u);
    } else {
      var curr_wpo_weight = 0.0;
      if (has_current) {
        let curr_transform = eengine_instance_current_object_to_world(instance);
        curr_wpo_weight = vsm_wpo_weight(
          curr_transform[3].xyz,
          instance.flags,
          constants.wpo_origin_dist,
          constants.wpo_params.x,
          constants.wpo_params.y
        );
      }
      let curr_is_wpo = curr_wpo_weight > 0.0;
      let curr_wind_pad = select(0.0, constants.wpo_params.x * curr_wpo_weight, curr_is_wpo);
      let current = light_bounds_padded(instance, curr_wind_pad);
      if (current.valid == 0u) {
          bounds.z = 1.0;
        atomicOr(&damages.invalid, 1u);
      } else if (current.caster_enabled != 0u) {
        bounds = vec4f(current.z, 0.0, 1.0);
        bounds_xy = current.xy;
      }
      let stamp = source_stamp(instance);
      if (constants.domain.w == 0u) {
        var prior: CasterSnapshot;
        if (constants.control.w != 0u) {
          let ordinal = prior_ordinals[id.x];
          if (ordinal != 0xffffffffu) {
            prior = previous_snapshots[ordinal];
          }
        } else {
          prior = snapshots[id.x];
        }
        let prev_is_wpo = prior.wpo.x != 0u;
        let prev_wind_pad = bitcast<f32>(prior.wpo.y);
        let prev_is_dyn_rigid = prior.wpo.z != 0u;
        let curr_is_dyn_rigid =
          has_current &&
          (!eengine_instance_motion_identity(instance) ||
            instance.dynamic_revision != 0u ||
            (instance.flags & ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u) != 0u);
        let old = light_bounds_padded(prior.instance, prev_wind_pad);
        if (old.valid == 0u) { atomicOr(&damages.invalid, 1u); }
        let changed = caster_changed(prior.instance, instance);
        let stampChanged = any(prior.source != stamp);
        let wpo_membership_changed = curr_is_wpo != prev_is_wpo;
        let dyn_rigid_membership_changed = curr_is_dyn_rigid != prev_is_dyn_rigid;
        let wind_pad_changed = abs(curr_wind_pad - prev_wind_pad) > 1e-4;
        // When both prior & current frames classify a rigid/skinned caster as dynamic in separated mode,
        // transform/skinning motion emits dynamic-only damage instead of re-rasterizing the static atlas.
        let dyn_rigid_transform_only =
          constants.wpo_params.z != 0.0 &&
          curr_is_dyn_rigid &&
          prev_is_dyn_rigid &&
          !stampChanged &&
          !wpo_membership_changed &&
          changed &&
          (prior.instance.flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.AlphaTested | GPU_INSTANCE_FLAGS.DoubleSided | GPU_INSTANCE_FLAGS.Transparent | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.GeometryPending | GPU_INSTANCE_FLAGS.WindAnimated}u) ==
            (instance.flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.AlphaTested | GPU_INSTANCE_FLAGS.DoubleSided | GPU_INSTANCE_FLAGS.Transparent | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.GeometryPending | GPU_INSTANCE_FLAGS.WindAnimated}u) &&
          prior.instance.geometry_record_index == instance.geometry_record_index &&
          prior.instance.instance_lifetime_generation == instance.instance_lifetime_generation;
        let static_changed = (changed && !dyn_rigid_transform_only) || stampChanged || wpo_membership_changed || dyn_rigid_membership_changed;
        let dynamic_only_changed =
          dyn_rigid_transform_only ||
          (!static_changed && curr_is_wpo && (constants.wpo_params.w != 0.0 || wind_pad_changed));
        if ((current.caster_enabled | old.caster_enabled) != 0u && (static_changed || dynamic_only_changed)) {
          var damage_old = old.xy;
          var damage_new = current.xy;
          var old_minimum = old.guarded_minimum;
          var new_minimum = current.guarded_minimum;
          if (!changed && !wpo_membership_changed && !dynamic_only_changed && stampChanged) {
            // Pure residency or content-version change: the rendered geometry
            // changes only where the newly available group and its coarse parents
            // live, not across the whole instance bounds. Without a proven
            // relation the conservative whole-instance damage stays in force.
            let tight = residency_influence_bounds(instance, source_index(instance), stamp);
            if (tight.valid != 0u && all(tight.xy.zw > tight.xy.xy)) {
              damage_old = tight.xy;
              damage_new = tight.xy;
              old_minimum = tight.guarded_minimum;
              new_minimum = tight.guarded_minimum;
            }
          }
          let is_static_damage = static_changed || constants.wpo_params.z == 0.0;
          let static_bit = select(0u, VSM_CASTER_DAMAGE_STATIC_BIT, is_static_damage);
          let old_mask = old.caster_enabled | select(0u, static_bit, old.caster_enabled != 0u);
          let new_mask = current.caster_enabled | select(0u, static_bit, current.caster_enabled != 0u);
          let ticket = atomicAdd(&damages.count, 1u);
          if (ticket < arrayLength(&damages.records)) {
            damages.records[ticket] = CasterDamage(damage_old, damage_new,
              vec4u(old_mask, new_mask, bitcast<u32>(old_minimum), bitcast<u32>(new_minimum)));
          } else { atomicOr(&damages.invalid, 2u); }
        }
      }
      if (has_current) {
        let snap_dyn_rigid =
          !eengine_instance_motion_identity(instance) ||
          instance.dynamic_revision != 0u ||
          (instance.flags & ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u) != 0u;
        snapshots[id.x] = CasterSnapshot(
          instance,
          stamp,
          vec4u(select(0u, 1u, curr_is_wpo), bitcast<u32>(curr_wind_pad), select(0u, 1u, snap_dyn_rigid), 0u)
        );
      }
    }
  }
  if (constants.control.z != 0u) {
    partial[lane] = bounds;
    partial_xy[lane] = bounds_xy;
    reduce(lane);
    if (lane == 0u) {
      scratch[group.x * 2u] = partial[0];
      scratch[group.x * 2u + 1u] = partial_xy[0];
    }
  }
}
@compute @workgroup_size(64)
fn publish_depth(@builtin(local_invocation_index) lane: u32) {
  var bounds = vec4f(1e20, -1e20, 0.0, 0.0);
  var bounds_xy = vec4f(1e20, 1e20, -1e20, -1e20);
  for (var index = lane; index < constants.domain.z; index += 64u) {
    bounds = combine(bounds, scratch[index * 2u]);
    let xy = scratch[index * 2u + 1u];
    bounds_xy = vec4f(min(bounds_xy.xy, xy.xy), max(bounds_xy.zw, xy.zw));
  }
  partial[lane] = bounds;
  partial_xy[lane] = bounds_xy;
  reduce(lane);
  if (lane == 0u) {
    let total = partial[0];
    depth_range[2] = vec4f(total.xy, total.w, select(1.0, 0.0, total.z != 0.0));
    let extent_xy = partial_xy[0];
    let margin_xy = (max(abs(extent_xy.xy), abs(extent_xy.zw)) + vec2f(1.0)) * 0.000004;
    depth_range[1] = vec4f(extent_xy.xy - margin_xy, extent_xy.zw + margin_xy);
    var minimum = select(-0.5, total.x, total.w > 0.0);
    var maximum = select(0.5, total.y, total.w > 0.0);
    let padding = max(0.01, max(abs(minimum), abs(maximum)) * 1e-5);
    minimum -= padding;
    maximum += padding;
    let prior = depth_range[0];
    let reset = constants.domain.w != 0u;
    let invalid = total.z != 0.0 || atomicLoad(&damages.invalid) != 0u;
    // Enclosed content changes keep cached reverse depth byte-for-byte. An
    // expansion revokes ALL ready content before any new depth consumer.
    if (reset || invalid || prior.w == 0.0 || minimum < prior.x || maximum > prior.y) {
      if (!reset && prior.w != 0.0) {
        minimum = min(minimum, prior.x);
        maximum = max(maximum, prior.y);
      }
      let min_quantum = max(0.02, constants.depth_policy.x);
      let quantum = exp2(ceil(log2(max(maximum - minimum, min_quantum))));
      if (reset || prior.w == 0.0 || minimum < prior.x) {
        minimum = (floor(minimum / quantum) - 1.0) * quantum;
      }
      if (reset || prior.w == 0.0 || maximum > prior.y) {
        maximum = (ceil(maximum / quantum) + 1.0) * quantum;
      }
      depth_range[0] = vec4f(minimum, maximum, 1.0 / max(maximum - minimum, 1e-5), select(1.0, 0.0, invalid));
      atomicStore(&damages.all_dirty, 1u);
    }
  }
}
`;
