/** Original rest-frame domain used by the existing targeted foliage producer.
 * Keep the same arithmetic when selecting the final profile at first cook. */
export function foliageHashDomain(document) {
  const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const mesh of document.meshes) {
    for (const primitive of mesh.primitives) {
      const accessor = document.accessors[primitive.attributes.POSITION];
      for (let axis = 0; axis < 3; axis++) {
        bounds[axis] = Math.min(bounds[axis], accessor.min[axis]);
        bounds[axis + 3] = Math.max(bounds[axis + 3], accessor.max[axis]);
      }
    }
  }
  const origin = bounds.slice(0, 3).map((value, axis) => (value + bounds[axis + 3]) * 0.5);
  const extent = Math.max(...origin.map((value, axis) => bounds[axis + 3] - value));
  return [...origin, 2 ** -Math.ceil(Math.log2(extent))];
}
