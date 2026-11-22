import type { GeometryTraversalAsset } from "../assets/geometry-product/GeometryControlIndex.js";
import type { GeometryProductDescriptorV1 } from "../assets/geometry-product/GeometryProductV1.js";
import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import { GPU_INSTANCE_RECORD_OFFSETS, GPU_INSTANCE_RECORD_STRIDE } from "../gpu/GpuInstanceAbi.js";
import {
  decodeHierarchyNodeV4,
  hierarchyNodeIsGroupV4,
  hierarchyNodeChildStartV4,
  hierarchyNodeChildCountV4
} from "../assets/GeometryAbiV4.js";

const envelopes = new WeakMap<GeometryProductDescriptorV1, Map<number, Float64Array>>();

function renderEnvelope(asset: GeometryTraversalAsset): Float64Array {
  let assets = envelopes.get(asset.descriptor);
  if (!assets) {
    assets = new Map();
    envelopes.set(asset.descriptor, assets);
  }
  const cached = assets.get(asset.asset);
  if (cached) return cached;
  const descriptor = asset.descriptor;
  const records = new DataView(
    descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset,
    descriptor.assetRecords.byteLength
  );
  const nodes = new DataView(
    descriptor.hierarchyNodes.buffer,
    descriptor.hierarchyNodes.byteOffset,
    descriptor.hierarchyNodes.byteLength
  );
  const first = records.getUint32(asset.asset * 128 + 72, true);
  const count = records.getUint32(asset.asset * 128 + 76, true);
  const box = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  // Union every LOD's actual Render bounds, including dilated coarse positions.
  // Source/Exact bounds and donor error spheres are not interchangeable here.
  for (let index = first; index < first + count; index++) {
    const root = decodeHierarchyNodeV4(nodes, descriptor.rootNodeIds[index]! * 48);
    for (let axis = 0; axis < 3; axis++) {
      box[axis] = Math.min(box[axis]!, root.bboxMin[axis]!);
      box[axis + 3] = Math.max(box[axis + 3]!, root.bboxMax[axis]!);
    }
  }
  assets.set(asset.asset, box);
  return box;
}

/** Union of every LOD's render bounds of one asset, in asset-local space:
 * min xyz then max xyz. Cached per descriptor. */
export const geometryTraversalRenderEnvelope = renderEnvelope;

export interface GeometryFrustumCertificate {
  readonly nodes: ReadonlyMap<number, readonly [number, number]>;
  readonly revision?: number;
}
export interface GeometryMetricCertificateView {
  readonly matrix: ArrayLike<number>;
  readonly width: number;
  readonly sse: number;
}

/** Immutable CPU copy of one frozen view, shared by every instance proof. */
export class GeometryTraversalCertificateView {
  readonly matrix = new Float64Array(16);
  readonly planes = new Float64Array(24);
  width = 0;
  height = 0;
  threshold = 0;
  wLength = 0;
  parallelX = 0;
  parallelY = 0;
  rowMagnitude = 0;
  focal = 0;

  readonly metricEnabled: boolean;
  constructor(
    readonly view: GeometryHierarchyView,
    projection?: GeometryMetricCertificateView
  ) {
    for (let plane = 0; plane < 6; plane++)
      for (let axis = 0; axis < 4; axis++) {
        this.planes[plane * 4 + axis] = Math.fround(view.frustumPlanes[plane]![axis]!);
      }
    this.metricEnabled = projection !== undefined;
    if (!projection) return;
    const m = this.matrix;
    for (let i = 0; i < 16; i++) m[i] = Math.fround(projection.matrix[i]!);
    const width = Math.fround(projection.width),
      height = Math.fround(view.viewportHeight);
    const threshold = Math.fround(projection.sse) * 0.9999;
    const x = new Float64Array(3);
    x[0] = m[0]! * width * 0.5;
    x[1] = m[4]! * width * 0.5;
    x[2] = m[8]! * width * 0.5;
    const y = new Float64Array(3);
    y[0] = m[1]! * height * 0.5;
    y[1] = m[5]! * height * 0.5;
    y[2] = m[9]! * height * 0.5;
    const wLength = Math.hypot(m[3]!, m[7]!, m[11]!);
    const direction = new Float64Array(3);
    direction[0] = m[3]! / wLength;
    direction[1] = m[7]! / wLength;
    direction[2] = m[11]! / wLength;
    const parallelX = x.reduce((sum, value, i) => sum + value * direction[i]!, 0);
    const parallelY = y.reduce((sum, value, i) => sum + value * direction[i]!, 0);
    const bx = new Float64Array(3);
    for (let i = 0; i < 3; i++) bx[i] = x[i]! - direction[i]! * parallelX;
    const by = new Float64Array(3);
    for (let i = 0; i < 3; i++) by[i] = y[i]! - direction[i]! * parallelY;
    const xx = bx.reduce((sum, value) => sum + value * value, 0);
    const yy = by.reduce((sum, value) => sum + value * value, 0);
    const cross = bx.reduce((sum, value, i) => sum + value * by[i]!, 0);
    const rowMagnitude = Math.hypot(...x, ...y);
    // Bound the production shader's conservative expression itself. Bounding
    // only the exact derivative would not justify its queue/output capacity.
    const focal =
      Math.sqrt(0.5 * (xx + yy + Math.hypot(xx - yy, 2 * cross))) * 1.0001 + rowMagnitude * 0.000030517578125;

    this.width = width;
    this.height = height;
    this.threshold = threshold;
    this.wLength = wLength;
    this.parallelX = parallelX;
    this.parallelY = parallelY;
    this.rowMagnitude = rowMagnitude;
    this.focal = focal;
  }
}

/** Per-instance CPU scratch for optional capacity proofs. It never owns a cut,
 * GPU geometry, or visibility. Reuse all node and math storage across frames. */
export class GeometryTraversalCertificateBuilder {
  readonly nodes = new Map<number, [number, number]>();
  revision = 0;
  private readonly pending: number[] = [];
  private readonly parents: number[] = [];
  private readonly values: [number, number][] = [];
  private valueCount = 0;
  private readonly affine = new Float64Array(12);
  private readonly localPlanes = new Float64Array(6 * 8);
  private context!: GeometryTraversalCertificateView;
  private scale = 0;
  private readonly hierarchy: DataView;
  private readonly assets: DataView;
  constructor(readonly asset: GeometryTraversalAsset) {
    const descriptor = asset.descriptor;
    this.hierarchy = new DataView(
      descriptor.hierarchyNodes.buffer,
      descriptor.hierarchyNodes.byteOffset,
      descriptor.hierarchyNodes.byteLength
    );
    this.assets = new DataView(
      descriptor.assetRecords.buffer,
      descriptor.assetRecords.byteOffset,
      descriptor.assetRecords.byteLength
    );
  }

  /** A View may reuse this mutable workspace for another placement. Retained
   * certificates own their pairs, since prove() recycles both Map and values. */
  snapshot(): GeometryFrustumCertificate {
    const nodes = new Map<number, readonly [number, number]>();
    for (const [node, value] of this.nodes) {
      nodes.set(node, [value[0], value[1]]);
    }
    return { nodes, revision: this.revision };
  }

  prepare(records: DataView, ordinal: number, context: GeometryTraversalCertificateView): void {
    this.context = context;
    const at = ordinal * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.current_affine;
    for (let i = 0; i < 12; i++) this.affine[i] = records.getFloat32(at + i * 4, true);
    const affine = this.affine;
    for (let index = 0; index < 6; index++) {
      const at = index * 8,
        plane = index * 4;
      const x = context.planes[plane]!,
        y = context.planes[plane + 1]!,
        z = context.planes[plane + 2]!;
      const w = context.planes[plane + 3]!;
      for (let axis = 0; axis < 3; axis++) {
        const column = axis * 4;
        this.localPlanes[at + axis] = x * affine[column]! + y * affine[column + 1]! + z * affine[column + 2]!;
        this.localPlanes[at + 4 + axis] =
          Math.abs(x * affine[column]!) +
          Math.abs(y * affine[column + 1]!) +
          Math.abs(z * affine[column + 2]!);
      }
      this.localPlanes[at + 3] = x * affine[3]! + y * affine[7]! + z * affine[11]! + w;
      this.localPlanes[at + 7] =
        Math.abs(x * affine[3]!) + Math.abs(y * affine[7]!) + Math.abs(z * affine[11]!) + Math.abs(w);
    }
    if (!context.metricEnabled) return;
    const a = this.affine;
    const dot = (i: number, j: number) => a[i]! * a[j]! + a[i + 1]! * a[j + 1]! + a[i + 2]! * a[j + 2]!;
    const xy = Math.abs(dot(0, 4)),
      xz = Math.abs(dot(0, 8)),
      yz = Math.abs(dot(4, 8));
    const scale =
      Math.sqrt(Math.max(dot(0, 0) + xy + xz, dot(4, 4) + xy + yz, dot(8, 8) + xz + yz)) * 1.000030517578125;
    this.scale = scale;
  }

  outside(node?: number): boolean {
    const box = node === undefined ? renderEnvelope(this.asset) : undefined;
    const at = (node ?? 0) * 48;
    const h = this.hierarchy;
    const lowX = box?.[0] ?? h.getFloat32(at + 16, true);
    const lowY = box?.[1] ?? h.getFloat32(at + 20, true);
    const lowZ = box?.[2] ?? h.getFloat32(at + 24, true);
    const highX = box?.[3] ?? h.getFloat32(at + 28, true);
    const highY = box?.[4] ?? h.getFloat32(at + 32, true);
    const highZ = box?.[5] ?? h.getFloat32(at + 36, true);
    const cx = (lowX + highX) * 0.5,
      cy = (lowY + highY) * 0.5,
      cz = (lowZ + highZ) * 0.5;
    const ex = (highX - lowX) * 0.5,
      ey = (highY - lowY) * 0.5,
      ez = (highZ - lowZ) * 0.5;
    const planes = this.localPlanes;
    for (let at = 0; at < planes.length; at += 8) {
      const extent = planes[at + 4]! * ex + planes[at + 5]! * ey + planes[at + 6]! * ez;
      const magnitude =
        planes[at + 4]! * (Math.abs(cx) + ex) +
        planes[at + 5]! * (Math.abs(cy) + ey) +
        planes[at + 6]! * (Math.abs(cz) + ez) +
        planes[at + 7]!;
      // M bounds |p| (|A| (|center| + extent) + |translation|) + |p.w|.
      // The production world-AABB transform and plane guards together are
      // <= (2*epsilon + epsilon^2)*M. Four epsilon also covers reassociation.
      const guard = magnitude * 0.00006103515625;
      const distance = planes[at]! * cx + planes[at + 1]! * cy + planes[at + 2]! * cz + planes[at + 3]!;
      if (Number.isFinite(distance + extent + guard) && distance + extent < -guard) return true;
    }
    return false;
  }

  private metricReject(node: number): boolean {
    if (!this.context.metricEnabled) return false;
    const { width, height, threshold, wLength, parallelX, parallelY, rowMagnitude, focal } = this.context;
    const scale = this.scale;
    const a = this.affine,
      m = this.context.matrix;
    const view = this.context.view;
    const hierarchy = this.hierarchy;

    const offset = node * 48;
    const error = hierarchy.getFloat32(offset + 40, true);
    if (error >= 3.4028234e38 || !Number.isFinite(scale)) return false;
    if (error === 0) return threshold >= 0;
    const worldError = error * scale;
    if (view.kind === "orthographic") {
      return (worldError / Math.fround(view.verticalWorldSize)) * height < threshold;
    }
    if (!(wLength > 1e-20)) return false;
    const lx = hierarchy.getFloat32(offset, true),
      ly = hierarchy.getFloat32(offset + 4, true);
    const lz = hierarchy.getFloat32(offset + 8, true),
      radius = hierarchy.getFloat32(offset + 12, true);
    const wx = a[0]! * lx + a[4]! * ly + a[8]! * lz + a[3]!;
    const wy = a[1]! * lx + a[5]! * ly + a[9]! * lz + a[7]!;
    const wz = a[2]! * lx + a[6]! * ly + a[10]! * lz + a[11]!;
    const mx = Math.abs(a[0]! * lx) + Math.abs(a[4]! * ly) + Math.abs(a[8]! * lz) + Math.abs(a[3]!);
    const my = Math.abs(a[1]! * lx) + Math.abs(a[5]! * ly) + Math.abs(a[9]! * lz) + Math.abs(a[7]!);
    const mz = Math.abs(a[2]! * lx) + Math.abs(a[6]! * ly) + Math.abs(a[10]! * lz) + Math.abs(a[11]!);
    const magnitude = Math.hypot(mx, my, mz);
    const support = radius * scale + magnitude * 0.000030517578125 + worldError;
    const clipX = m[0]! * wx + m[4]! * wy + m[8]! * wz + m[12]!;
    const clipY = m[1]! * wx + m[5]! * wy + m[9]! * wz + m[13]!;
    const clipW = m[3]! * wx + m[7]! * wy + m[11]! * wz + m[15]!;
    const guard =
      (Math.abs(m[3]! * wx) + Math.abs(m[7]! * wy) + Math.abs(m[11]! * wz) + Math.abs(m[15]!)) *
      0.000030517578125;
    const minimum = clipW - support * wLength * 1.000030517578125 - guard;
    if (!(minimum > Math.fround(view.nearPlane) * wLength * 1.0001)) return false;
    const pixelX = clipX * width * 0.5,
      pixelY = clipY * height * 0.5;
    const offsetX = (parallelX * clipW) / wLength,
      offsetY = (parallelY * clipW) / wLength;
    const numerator =
      Math.hypot(pixelX - offsetX, pixelY - offsetY) +
      support * focal +
      (Math.hypot(pixelX, pixelY) + Math.hypot(offsetX, offsetY) + rowMagnitude * magnitude) *
        0.00006103515625;
    const upper =
      worldError *
      Math.hypot(focal / minimum, (numerator * wLength * 1.000030517578125) / (minimum * minimum)) *
      1.0001;
    return Number.isFinite(upper) && upper < threshold;
  }

  private set(node: number, refs: number, queue: number): void {
    let value = this.values[this.valueCount++];
    if (!value) {
      value = [0, 0];
      this.values.push(value);
    }
    value[0] = refs;
    value[1] = queue;
    this.nodes.set(node, value);
  }

  prove(budget: { remaining: number }, localBudget = 256): GeometryFrustumCertificate | undefined {
    if (budget.remaining <= 0) return undefined;
    this.revision++;
    this.nodes.clear();
    this.valueCount = 0;
    const { pending, parents, nodes, hierarchy, assets } = this;
    const { descriptor, bounds } = this.asset;
    pending.length = 0;
    parents.length = 0;
    const first = assets.getUint32(this.asset.asset * 128 + 72, true);
    const count = assets.getUint32(this.asset.asset * 128 + 76, true);
    for (let i = first; i < first + count; i++) pending.push(descriptor.rootNodeIds[i]!);
    for (let cursor = 0; cursor < pending.length && budget.remaining > 0 && localBudget > 0; cursor++) {
      const node = pending[cursor]!;
      if (bounds.queueNodes[node] === 0) continue;
      budget.remaining--;
      localBudget--;
      if (this.outside(node) || this.metricReject(node)) {
        this.set(node, 0, 1);
        continue;
      }
      const packed = hierarchy.getUint32(node * 48 + 44, true);
      if (hierarchyNodeIsGroupV4(packed)) continue;
      const child = hierarchyNodeChildStartV4(packed),
        children = hierarchyNodeChildCountV4(packed);
      parents.push(node);
      for (let i = 0; i < children; i++) pending.push(child + i);
    }
    for (let parent = parents.length; parent-- > 0; ) {
      const node = parents[parent]!,
        packed = hierarchy.getUint32(node * 48 + 44, true);
      const child = hierarchyNodeChildStartV4(packed),
        children = hierarchyNodeChildCountV4(packed);
      let refs = 0,
        queue = 0;
      for (let i = 0; i < children; i++) {
        const result = nodes.get(child + i);
        refs += result?.[0] ?? bounds.counts[child + i]!;
        queue += result?.[1] ?? bounds.queueNodes[child + i]!;
      }
      this.set(node, refs, Math.min(bounds.queueNodes[node]!, Math.max(children, queue)));
    }
    return nodes.size ? this : undefined;
  }
}

export function geometryTraversalOutsideFrustum(
  asset: GeometryTraversalAsset,
  records: DataView,
  ordinal: number,
  view: GeometryHierarchyView,
  node?: number
): boolean {
  const builder = new GeometryTraversalCertificateBuilder(asset);
  builder.prepare(records, ordinal, new GeometryTraversalCertificateView(view));
  return builder.outside(node);
}

export function geometryTraversalFrustumCertificate(
  asset: GeometryTraversalAsset,
  records: DataView,
  ordinal: number,
  view: GeometryHierarchyView,
  budget: { remaining: number },
  projection?: GeometryMetricCertificateView,
  localBudget = 256
): GeometryFrustumCertificate | undefined {
  const builder = new GeometryTraversalCertificateBuilder(asset);
  builder.prepare(records, ordinal, new GeometryTraversalCertificateView(view, projection));
  return builder.prove(budget, localBudget);
}
