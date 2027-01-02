export type GeometryHierarchyFrustumPlane = readonly [number, number, number, number];

interface GeometryHierarchyViewBase {
  readonly cameraPosition: readonly [number, number, number];
  readonly viewportHeight: number;
  readonly frustumPlanes: readonly GeometryHierarchyFrustumPlane[];
}

export interface GeometryHierarchyPerspectiveView extends GeometryHierarchyViewBase {
  readonly kind: "perspective";
  readonly verticalFovRadians: number;
  readonly nearPlane: number;
}

export interface GeometryHierarchyOrthographicView extends GeometryHierarchyViewBase {
  readonly kind: "orthographic";
  readonly verticalWorldSize: number;
}

export type GeometryHierarchyView =
  | GeometryHierarchyPerspectiveView
  | GeometryHierarchyOrthographicView;
