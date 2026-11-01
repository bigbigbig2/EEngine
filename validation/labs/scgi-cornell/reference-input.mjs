import fs from "node:fs/promises";
const glb = await fs.readFile("examples/modules/scgi-cornell-box/assets/source/three-ssgi-cornell.glb");
const jsonBytes = glb.readUInt32LE(12),
  j = JSON.parse(glb.subarray(20, 20 + jsonBytes)),
  bin = glb.subarray(28 + jsonBytes);
const accessor = (id) => {
  const a = j.accessors[id],
    v = j.bufferViews[a.bufferView],
    n = { SCALAR: 1, VEC2: 2, VEC3: 3 }[a.type],
    size = { 5126: 4, 5123: 2, 5125: 4 }[a.componentType],
    read = { 5126: "readFloatLE", 5123: "readUInt16LE", 5125: "readUInt32LE" }[a.componentType];
  return Array.from({ length: a.count }, (_, i) =>
    Array.from({ length: n }, (_, c) =>
      bin[read]((v.byteOffset ?? 0) + (a.byteOffset ?? 0) + i * (v.byteStride ?? size * n) + c * size)
    )
  );
};
const triangles = [];
for (let instance = 0; instance < j.nodes.length; instance++) {
  const node = j.nodes[instance],
    m = node.matrix;
  for (const p of j.meshes[node.mesh].primitives) {
    const positions = accessor(p.attributes.POSITION),
      indices = accessor(p.indices).flat(),
      mat = j.materials[p.material],
      base = mat.pbrMetallicRoughness.baseColorFactor?.slice(0, 3) ?? [1, 1, 1],
      unlit = Boolean(mat.extensions?.KHR_materials_unlit);
    const world = positions.map((v) =>
      [0, 1, 2].map((c) => m[c] * v[0] + m[c + 4] * v[1] + m[c + 8] * v[2] + m[c + 12])
    );
    for (let t = 0; t < indices.length; t += 3)
      triangles.push([
        instance,
        Number(unlit),
        Number(node.extras.castShadow),
        ...base,
        ...world[indices[t]],
        ...world[indices[t + 1]],
        ...world[indices[t + 2]]
      ]);
  }
}
const [snapshotPath, output] = process.argv.slice(2);
if (!snapshotPath || !output) throw new Error("pass fixed diagnostic JSON and output prefix");
const data = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
const selected = data.targets.map((target, i) => {
  const point = data.series[0].points[i];
  if (!point || point.lifetime !== target.lifetime || point.version !== target.version)
    throw new Error("fixed identity missing");
  return { ...point, instance: point.identity[2] };
});
const text = [
  triangles.length,
  ...triangles.map((t) => t.join(" ")),
  selected.length,
  ...selected.map((p) => [p.slot, p.instance, ...p.position, ...p.normal, ...p.a0].join(" "))
].join("\n");
await fs.writeFile(output + ".txt", text);
await fs.writeFile(output + ".json", JSON.stringify({ patches: selected }));
