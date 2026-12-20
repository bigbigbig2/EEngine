import {
  createSourceGeometry,
  type SourceGeometry,
  type SourceGeometryInput
} from "../assets/SourceGeometry.js";
import { ReadonlyNumericView } from "../core/math/ReadonlyNumericView.js";
import type { OctahedralImpostorHandle } from "../render/foliage/OctahedralImpostorAtlas.js";
import type { SparseOpacityMicromapN3 } from "./SparseOpacityMicromap.js";

let nextGeometryId = 0;

/** Immutable, owned authoring geometry version; it allocates no GPU or meshlets.
 * Replace Mesh.geometry to edit content. snapshot() returns independently owned
 * cooker input, so callers cannot mutate an asynchronous cook through aliases.
 */
export class Geometry {
  readonly id = nextGeometryId++;
  name = "";
  /** Optional baked distant octahedral impostor shared by all meshes using this prototype. */
  impostor: OctahedralImpostorHandle | undefined;
  /** Optional Card G.5 / H2 sparse-indexed N=3 SW-OMM for AlphaTested foliage shadow fast paths (`0 B` on opaque). */
  opacityMicromap: SparseOpacityMicromapN3 | undefined;
  readonly #source: SourceGeometry;
  readonly #bounds: { readonly box: ReadonlyNumericView; readonly sphere: ReadonlyNumericView };
  #convexSolid: boolean | undefined;

  constructor(input: SourceGeometryInput | SourceGeometry) {
    this.#source = createSourceGeometry(
      "topology" in input
        ? {
            sourceId: input.sourceId,
            indices: input.indices,
            attributes: [...input.attributes.values()],
            materialRanges: input.materialRanges
          }
        : input
    );
    this.#bounds = Object.freeze({
      box: new ReadonlyNumericView(this.#source.bounds.box),
      sphere: new ReadonlyNumericView(this.#source.bounds.sphere)
    });
  }

  get bounds(): { readonly box: ReadonlyNumericView; readonly sphere: ReadonlyNumericView } {
    return this.#bounds;
  }
  getVertexCount(): number {
    return this.#source.vertexCount;
  }
  getIndexCount(): number {
    return this.#source.indices.length;
  }
  snapshot(): SourceGeometry {
    return createSourceGeometry({
      sourceId: this.#source.sourceId,
      indices: this.#source.indices,
      attributes: [...this.#source.attributes.values()],
      materialRanges: this.#source.materialRanges
    });
  }
  hash(): number {
    return this.id;
  }
  /**
   * True when every sampled triangle face is a supporting hyperplane of the mesh
   * (i.e. all sampled vertices lie on one side of every face plane, so no ray can exit and re-enter the solid).
   * Evaluated lazily once per Geometry prototype and cached.
   */
  isConvexSolid(): boolean {
    if (this.#convexSolid !== undefined) {
      return this.#convexSolid;
    }
    const src = this.#source;
    let pos = src.attributes.get("position") ?? src.attributes.get("POSITION");
    if (!pos) {
      for (const stream of src.attributes.values()) {
        if (stream.semantic.toLowerCase() === "position") {
          pos = stream;
          break;
        }
      }
    }
    const triCount = src.triangleCount;
    const vCount = src.vertexCount;
    if (!pos || pos.componentCount < 3 || pos.dataType !== "float32" || triCount < 4 || vCount < 4) {
      this.#convexSolid = false;
      return false;
    }
    const pData = pos.data;
    const stride = pos.componentCount;
    const idx = src.indices;
    const radius = Math.max(src.bounds.sphere[3] ?? 1.0, 1e-3);
    const epsRatio = Math.max(1e-4, radius * 2.5e-3);
    const vStep = Math.max(1, Math.floor(vCount / 48));
    const tStep = Math.max(1, Math.floor(triCount / 320));
    let isConvex = true;
    for (let ti = 0; ti < triCount; ti += tStep) {
      const i0 = idx[ti * 3]! * stride;
      const i1 = idx[ti * 3 + 1]! * stride;
      const i2 = idx[ti * 3 + 2]! * stride;
      const v0x = pData[i0]!, v0y = pData[i0 + 1]!, v0z = pData[i0 + 2]!;
      const e1x = pData[i1]! - v0x, e1y = pData[i1 + 1]! - v0y, e1z = pData[i1 + 2]! - v0z;
      const e2x = pData[i2]! - v0x, e2y = pData[i2 + 1]! - v0y, e2z = pData[i2 + 2]! - v0z;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen <= 1e-10) {
        continue;
      }
      const tol = epsRatio * nLen;
      let hasPos = false;
      let hasNeg = false;
      for (let vi = 0; vi < vCount; vi += vStep) {
        const vb = vi * stride;
        const d = (pData[vb]! - v0x) * nx + (pData[vb + 1]! - v0y) * ny + (pData[vb + 2]! - v0z) * nz;
        if (d > tol) hasPos = true;
        else if (d < -tol) hasNeg = true;
        if (hasPos && hasNeg) {
          isConvex = false;
          break;
        }
      }
      if (!isConvex) {
        break;
      }
    }
    this.#convexSolid = isConvex;
    return isConvex;
  }
  equals(other: Geometry): boolean {
    return this === other;
  }
}
