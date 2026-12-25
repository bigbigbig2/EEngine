import { NATIVE_PRIMARY_RAY_CONTEXT_WGSL } from "./native_ray_material_context.js";
/** Shared exact raster CXY material semantics for Native Surface. */
export const NATIVE_GEOMETRY_INPUTS_WGSL = /* wgsl */ `
${NATIVE_PRIMARY_RAY_CONTEXT_WGSL}
fn native_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let length2 = dot(value, value);
  if length2 > 1e-20 {
    return value * inverseSqrt(length2);
  }
  return fallback;
}
fn native_attribute(corners: GeometryCorners, weights: vec3f) -> vec4f {
  return corners.p0 * weights.x + corners.p1 * weights.y + corners.p2 * weights.z;
}
fn native_geometry_input(corners: GeometryCompletion, weights: vec3f, kind: u32) -> vec4f {
  let position = native_attribute(corners.position, weights);
  let geometric = native_safe_normal(corners.world_plane.xyz, vec3f(0.0, 0.0, 1.0));
  let raw = native_attribute(corners.normal, weights);
  let unflipped = native_safe_normal(raw.xyz, geometric);
  let flip = (corners.flags & 16u) != 0u && dot(unflipped, settings.camera_position_exposure.xyz - position.xyz) < 0.0;
  let normal = select(unflipped, -unflipped, flip);
  let raw_tangent = native_attribute(corners.tangent, weights);
  let fallback = native_safe_normal(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(unflipped.z) > 0.99), unflipped), vec3f(1.0, 0.0, 0.0));
  let tangent = native_safe_normal(raw_tangent.xyz - unflipped * dot(unflipped, raw_tangent.xyz), fallback);
  switch kind {
    case 1u: { return vec4f(native_attribute(corners.uv, weights).xy, 0.0, 0.0); }
    case 2u: { return vec4f(native_attribute(corners.uv, weights).zw, 0.0, 0.0); }
    case 3u: { return native_attribute(corners.uv2, weights); }
    case 4u: { return native_attribute(corners.color, weights); }
    case 5u, 11u: { return vec4f(normal, raw.w); }
    case 6u, 12u: { return vec4f(select(tangent, -tangent, flip), raw_tangent.w); }
    case 7u, 10u: { return position; }
    case 8u: { return vec4f(native_safe_normal(settings.camera_position_exposure.xyz - position.xyz, normal), 0.0); }
    case 9u: { return vec4f(settings.camera_position_exposure.xyz, 1.0); }
    case 13u: { return settings.view_matrix * position; }
    case 14u: { return vec4f((settings.view_matrix * vec4f(normal, 0.0)).xyz, raw.w); }
    case 15u: { return vec4f(native_primary_ray_outgoing(settings.camera_position_exposure.xyz, position.xyz, settings.view_projection, settings.view_matrix), 0.0); }
    case 16u: { return vec4f(geometric, 0.0); }
    case 17u: { return vec4f(f32(dot(geometric, native_primary_ray_outgoing(settings.camera_position_exposure.xyz, position.xyz, settings.view_projection, settings.view_matrix)) >= 0.0), 0.0, 0.0, 0.0); }
    case 18u: { return vec4f(1.0,0.0,0.0,0.0); }
    default: { return vec4f(0.0); }
  }
}
`;

const SAMPLE_KINDS = new Set([5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17]);
const NORMAL_KINDS = new Set([5, 6, 8, 11, 12, 14]);
const TANGENT_KINDS = new Set([6, 12]);

/** Whether the generated kind functions consume a shared per-point sample. */
export function nativeGeometryUsesSample(kinds: ReadonlySet<number>): boolean {
  for (const kind of kinds) {
    if (SAMPLE_KINDS.has(kind)) {
      return true;
    }
  }
  return false;
}

function hasAny(kinds: ReadonlySet<number>, values: ReadonlySet<number>): boolean {
  for (const value of values) {
    if (kinds.has(value)) {
      return true;
    }
  }
  return false;
}

interface SamplePlan {
  readonly fields: readonly string[];
  readonly prelude: string;
  readonly arguments: readonly string[];
}

function samplePlan(kinds: ReadonlySet<number>): SamplePlan {
  const needNormal = hasAny(kinds, NORMAL_KINDS);
  const needRayGeom = kinds.has(16) || kinds.has(17);
  const rayGeomPrelude = needRayGeom && !needNormal ? "  let geometric = native_safe_normal(corners.world_plane.xyz, vec3f(0.0, 0.0, 1.0));\n" : "";
  const needTangent = hasAny(kinds, TANGENT_KINDS);
  const needUV = kinds.has(1) || kinds.has(2);
  const needUV2 = kinds.has(3);
  const needColor = kinds.has(4);
  const needSourceLocal=kinds.has(19);
  const normalPrelude = needNormal
    ? `  let geometric = native_safe_normal(corners.world_plane.xyz, vec3f(0.0, 0.0, 1.0));
  let raw = native_attribute(corners.normal, weights);
  let unflipped = native_safe_normal(raw.xyz, geometric);
  let flip = (corners.flags & 16u) != 0u &&
    dot(unflipped, settings.camera_position_exposure.xyz - position.xyz) < 0.0;
  let normal = select(unflipped, -unflipped, flip);
  let normal_w = raw.w;
`
    : "";
  const tangentPrelude = needTangent
    ? `  let raw_tangent = native_attribute(corners.tangent, weights);
  let fallback = native_safe_normal(cross(select(vec3f(0.0, 0.0, 1.0),
    vec3f(0.0, 1.0, 0.0), abs(unflipped.z) > 0.99), unflipped), vec3f(1.0, 0.0, 0.0));
  let tangent = native_safe_normal(raw_tangent.xyz - unflipped * dot(unflipped, raw_tangent.xyz), fallback);
  let oriented_tangent = select(tangent, -tangent, flip);
  let tangent_w = raw_tangent.w;
`
    : "";
  const uvPrelude = needUV ? "  let uv = native_attribute(corners.uv, weights);\n" : "";
  const uv2Prelude = needUV2 ? "  let uv2 = native_attribute(corners.uv2, weights);\n" : "";
  const sourceLocalPrelude=needSourceLocal?"  let source_local = native_attribute(corners.source_local, weights);\n":"";
  const colorPrelude = needColor ? "  let color = native_attribute(corners.color, weights);\n" : "";
  return {
    fields: [
      "  position: vec4f,",
      ...(needRayGeom ? ["  ray_geometric: vec3f,"] : []),
      ...(needNormal ? ["  normal: vec3f,", "  normal_w: f32,"] : []),
      ...(needTangent ? ["  tangent: vec3f,", "  tangent_w: f32,"] : []),
      ...(needUV ? ["  uv: vec4f,"] : []),
      ...(needUV2 ? ["  uv2: vec4f,"] : []),
      ...(needColor ? ["  color: vec4f,"] : []),
      ...(needSourceLocal ? ["  source_local: vec4f,"] : [])
    ],
    prelude: rayGeomPrelude + normalPrelude + tangentPrelude + uvPrelude + uv2Prelude + colorPrelude + sourceLocalPrelude,
    arguments: [
      "    position,",
      ...(needRayGeom ? ["    geometric,"] : []),
      ...(needNormal ? ["    normal,", "    normal_w,"] : []),
      ...(needTangent ? ["    oriented_tangent,", "    tangent_w,"] : []),
      ...(needUV ? ["    uv,"] : []),
      ...(needUV2 ? ["    uv2,"] : []),
      ...(needColor ? ["    color,"] : []),
      ...(needSourceLocal ? ["    source_local,"] : [])
    ]
  };
}

function sampleDeclaration(typeName: string, functionName: string, kinds: ReadonlySet<number>): string {
  const plan = samplePlan(kinds);
  return `struct ${typeName} {
${plan.fields.join("\n")}
}
fn ${functionName}(corners: GeometryCompletion, weights: vec3f) -> ${typeName} {
  let position = native_attribute(corners.position, weights);
${plan.prelude}  return ${typeName}(
${plan.arguments.join("\n")}
  );
}`;
}

function directInputFunction(name: string, expression: string): string {
  return `fn ${name}(
  corners: GeometryCompletion,
  weights: vec3f
) -> vec4f {
  return ${expression};
}`;
}

function inputExpression(expressions: Record<number, string>, kind: number): string {
  const expression = expressions[kind];
  if (expression === undefined) {
    throw new Error(`Unsupported native geometry input kind ${kind}`);
  }
  return expression;
}

/** Specialize semantic access before WGSL compilation. Center and neighbor
 * points use separate demand sets; a point builds only the fields it needs. */
export function nativeGeometryInputsWgsl(
  centerKinds: ReadonlySet<number>,
  neighborKinds: ReadonlySet<number> = centerKinds
): string {
  const prefix = NATIVE_GEOMETRY_INPUTS_WGSL.slice(0, NATIVE_GEOMETRY_INPUTS_WGSL.indexOf("fn native_geometry_input("));
  const directExpressions: Record<number, string> = {
    1: "vec4f(native_attribute(corners.uv, weights).xy, 0.0, 0.0)",
    2: "vec4f(native_attribute(corners.uv, weights).zw, 0.0, 0.0)",
    3: "native_attribute(corners.uv2, weights)",
    4: "native_attribute(corners.color, weights)",
    5: "vec4f(normal, raw.w)",
    6: "vec4f(select(tangent, -tangent, flip), raw_tangent.w)",
    7: "position",
    8: "vec4f(native_safe_normal(settings.camera_position_exposure.xyz - position.xyz, normal), 0.0)",
    9: "vec4f(settings.camera_position_exposure.xyz, 1.0)",
    10: "position",
    11: "vec4f(normal, raw.w)",
    12: "vec4f(select(tangent, -tangent, flip), raw_tangent.w)",
    13: "settings.view_matrix * position",
    14: "vec4f((settings.view_matrix * vec4f(normal, 0.0)).xyz, raw.w)",
    15: "vec4f(native_primary_ray_outgoing(settings.camera_position_exposure.xyz, position.xyz, settings.view_projection, settings.view_matrix),0.0)",
    16: "vec4f(geometric,0.0)",
    17: "vec4f(f32(dot(geometric,native_primary_ray_outgoing(settings.camera_position_exposure.xyz, position.xyz, settings.view_projection, settings.view_matrix))>=0.0),0.0,0.0,0.0)",
    18: "vec4f(1.0,0.0,0.0,0.0)",
    19:"native_attribute(corners.source_local,weights)",
  };

  const sampleExpressions: Record<number, string> = {
    1: "vec4f(sample.uv.xy, 0.0, 0.0)",
    2: "vec4f(sample.uv.zw, 0.0, 0.0)",
    3: "sample.uv2",
    4: "sample.color",
    5: "vec4f(sample.normal, sample.normal_w)",
    6: "vec4f(sample.tangent, sample.tangent_w)",
    7: "sample.position",
    8: "vec4f(native_safe_normal(settings.camera_position_exposure.xyz - sample.position.xyz, sample.normal), 0.0)",
    9: "vec4f(settings.camera_position_exposure.xyz, 1.0)",
    10: "sample.position",
    11: "vec4f(sample.normal, sample.normal_w)",
    12: "vec4f(sample.tangent, sample.tangent_w)",
    13: "settings.view_matrix * sample.position",
    14: "vec4f((settings.view_matrix * vec4f(sample.normal, 0.0)).xyz, sample.normal_w)",
    15: "vec4f(native_primary_ray_outgoing(settings.camera_position_exposure.xyz,sample.position.xyz,settings.view_projection,settings.view_matrix),0.0)",
    16: "vec4f(sample.ray_geometric,0.0)",
    17: "vec4f(f32(dot(sample.ray_geometric,native_primary_ray_outgoing(settings.camera_position_exposure.xyz,sample.position.xyz,settings.view_projection,settings.view_matrix))>=0.0),0.0,0.0,0.0)",
    18: "vec4f(1.0,0.0,0.0,0.0)",
    19:"sample.source_local"
  };
  const parts = [prefix];
  const centerSample = nativeGeometryUsesSample(centerKinds);
  const neighborSample = nativeGeometryUsesSample(neighborKinds);
  if (centerSample) {
    parts.push(sampleDeclaration("NativeGeometrySample", "native_geometry_sample", centerKinds));
    parts.push([...centerKinds].map((kind) => `fn native_geometry_input_${kind}(
  sample: NativeGeometrySample
) -> vec4f {
  return ${inputExpression(sampleExpressions, kind)};
}`).join("\n"));
  } else {
    parts.push([...centerKinds].map((kind) =>
      directInputFunction(`native_geometry_input_${kind}`, inputExpression(directExpressions, kind))
    ).join("\n"));
  }
  if (neighborSample) {
    parts.push(sampleDeclaration(
      "NativeGeometryNeighborSample",
      "native_geometry_neighbor_sample",
      neighborKinds
    ));
    parts.push([...neighborKinds].map((kind) => `fn native_geometry_input_neighbor_${kind}(
  sample: NativeGeometryNeighborSample
) -> vec4f {
  return ${inputExpression(sampleExpressions, kind)};
}`).join("\n"));
  } else {
    parts.push([...neighborKinds].map((kind) =>
      directInputFunction(
        `native_geometry_input_neighbor_${kind}`,
        inputExpression(directExpressions, kind)
      )
    ).join("\n"));
  }
  return parts.filter((part) => part.length > 0).join("\n");
}
