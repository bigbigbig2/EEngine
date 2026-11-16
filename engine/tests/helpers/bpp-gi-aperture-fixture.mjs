// Complete two-sided 2cm wall pair with a shared door/window aperture.
// Kept independent of production serialization and query selection.
export function bppGiApertureFixture() {
  const verts = [],
    idx = [],
    size = 48;
  for (let side = 0; side < 2; side++)
    for (let y = 0; y <= size; y++)
      for (let x = 0; x <= size; x++)
        verts.push(
          (x / size - 0.5) * 2,
          (y / size - 0.5) * 2,
          side * 0.02,
          0,
          0,
          side ? -1 : 1,
          1,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
          1,
          1,
          1,
        );
  for (let side = 0; side < 2; side++)
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        if (x >= 20 && x < 28 && y >= 16 && y < 32) continue;
        const a = side * (size + 1) ** 2 + y * (size + 1) + x,
          b = a + 1,
          c = a + size + 1,
          d = c + 1;
        idx.push(a, b, c, b, d, c);
      }
  return {
    vertices: new Float32Array(verts),
    indices: new Uint32Array(idx),
    materialId: 0,
    meshletFlags: 25,
    attributeMask: 3,
    generateNormals: false,
  };
}
