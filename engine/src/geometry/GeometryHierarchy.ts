import {
  geometryVisibilityPathFromFlags,
  type GeometryAssetPackage,
  type GeometryClusterRecord,
} from "../assets/GeometryAssetPackage.js";
import { vec3 } from "gl-matrix";

type GeometryHierarchyFrustumPlane = readonly [number, number, number, number];

interface GeometryHierarchyViewBase {
  readonly cameraPosition: readonly [number, number, number];
  readonly viewportHeight: number;
  readonly frustumPlanes: readonly GeometryHierarchyFrustumPlane[];
}

interface GeometryHierarchyPerspectiveView extends GeometryHierarchyViewBase {
  readonly kind: "perspective";
  readonly verticalFovRadians: number;
  readonly nearPlane: number;
}

interface GeometryHierarchyOrthographicView extends GeometryHierarchyViewBase {
  readonly kind: "orthographic";
  readonly verticalWorldSize: number;
}

export type GeometryHierarchyView = GeometryHierarchyPerspectiveView | GeometryHierarchyOrthographicView;
