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
  equals(other: Geometry): boolean {
    return this === other;
  }
}
