/** Canonical source attribute semantics, independent of GPU packing. */
export const GeometryAttribute = {
  Position: "position",
  Normal: "normal",
  Tangent: "tangent",
  Uv0: "uv0",
  Uv1: "uv1",
  Color: "color",
  Joints: "joints",
  Weights: "weights"
} as const;
