// GI P3-S1 surface-card capture fragment (docs/design/eengine-gi-2026-11.md, "P3").
//
// Forward fragment of nativePacketVisibilityShader (vertexSpace "view"): the complete
// Native material program is evaluated once per card texel and written to the three
// rgba8unorm card atlases. No lighting, no blending; depth is the card's orthographic z.
// MASK uses the material's fixed cutoff (never alpha hash: cards need a stable average).
// Virtual-texture programs bind the feedback buffer but never record (cards are not a
// screen demand); the capture owner binds a disabled feedback header.
import type { NativeMaterialProgram } from "./native_material.js";
import type { NativePacketForwardFragment } from "./native_packet_visibility.js";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../virtual_texture.js";
import { GI_CARD_EMISSIVE_SCALE } from "../../render/gi/GiSurfaceCache.js";

/** Octahedral unit-vector encode to [0, 1]^2 (same mapping as environment_ibl oct_encode, remapped). */
export const GI_CARD_OCT_ENCODE_WGSL = /* wgsl */ `
fn gi_card_oct_encode(n: vec3f) -> vec2f {
  let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  let folded = select(p, (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0)), n.z < 0.0);
  return folded * 0.5 + vec2f(0.5);
}`;

export function nativeCardCaptureForward(
  program: NativeMaterialProgram,
  alphaMask: boolean
): NativePacketForwardFragment {
  const output = (name: string): readonly number[] | undefined => program.outputs[name];
  const scalar = (name: string, fallback: string): string => {
    const slots = output(name);
    return slots === undefined ? fallback : `values[${slots[0]}u]`;
  };
  const vector = (name: string, fallback: string): string => {
    const slots = output(name);
    return slots === undefined
      ? fallback
      : `vec3f(${slots.slice(0, 3).map((slot) => `values[${slot}u]`).join(", ")})`;
  };
  const mapped =
    output("normalTS") === undefined
      ? "normal"
      : `select(normal, native_card_safe_normal(basis * ${vector("normalTS", "vec3f(0.0, 0.0, 1.0)")}, normal), ${scalar("normalTSValidity", "1.0")} > 0.5)`;
  return Object.freeze({
    // Normal and tangent varyings are required for the mapped world normal.
    lit: true,
    feedback: !!program.virtualTextures,
    lightingLayout: [],
    geometryLayout: [],
    declarations: /* wgsl */ `
struct NativeForwardSettings { camera_position_exposure: vec4f, view_matrix: mat4x4f }
var<private> settings: NativeForwardSettings;
const GI_CARD_EMISSIVE_SCALE: f32 = ${GI_CARD_EMISSIVE_SCALE.toFixed(1)};
${program.virtualTextures ? VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL : ""}
${GI_CARD_OCT_ENCODE_WGSL}
fn native_card_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let squared = dot(value, value);
  if squared > 1e-20 { return value * inverseSqrt(squared); }
  return fallback;
}
struct NativeOitOutput {
  @location(0) albedo_opacity: vec4f,
  @location(1) normal_depth: vec4f,
  @location(2) emissive: vec4f,
}
`,
    body: /* wgsl */ `
  ${program.virtualTextures ? "native_vt_feedback_active = false;" : ""}
  settings.camera_position_exposure = vec4f(view.camera_position.xyz, 1.0);
  settings.view_matrix = view.view_matrix;
  let values = native_material_evaluate(entry.constant_base, inputs);
  let alpha = clamp(${scalar("alpha", "1.0")}, 0.0, 1.0);
  ${alphaMask ? "if alpha < native_material_constant(entry.constant_base, " + program.constants.length + "u) { discard; }" : ""}
  let basis = mat3x3f(tangent, cross(normal, tangent) * fragment.tangent.w, normal);
  let mapped_normal = ${mapped};
  let base = clamp(${vector("baseColor", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0));
  let emissive = max(${vector("emissive", "vec3f(0.0)")}, vec3f(0.0));
  var out: NativeOitOutput;
  out.albedo_opacity = vec4f(base, ${alphaMask ? "1.0" : "alpha"});
  out.normal_depth = vec4f(gi_card_oct_encode(mapped_normal), clamp(fragment.position.z, 0.0, 1.0), 1.0);
  out.emissive = vec4f(clamp(emissive / GI_CARD_EMISSIVE_SCALE, vec3f(0.0), vec3f(1.0)), 1.0);
  return out;
`
  });
}
