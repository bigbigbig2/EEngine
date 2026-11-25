// Real 1x1 PNG for tests that exercise source-image admission as well as geometry.
// Decoded with atob so the fixture stays loadable in the browser distribution consumer.
export const opaquePixelPng = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0));

/** @param {(document: any, accessor: (...args: any[]) => number) => void} edit */
export function modelGlbFixture(edit = () => {}, imageBytes = new Uint8Array([1, 2, 3, 4])) {
  const chunks = [],
    views = [],
    accessors = [];
  let length = 0;
  const accessor = (values, type, componentType = 5126, normalized = false) => {
    const padding = (4 - (length % 4)) % 4;
    if (padding) {
      chunks.push(new Uint8Array(padding));
      length += padding;
    }
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    const view = views.length;
    views.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
    chunks.push(bytes);
    length += bytes.length;
    const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[type];
    const index = accessors.length;
    accessors.push({
      bufferView: view,
      componentType,
      count: values.length / components,
      type,
      normalized,
      ...(type === "VEC3" && index === 0 ? { min: [0, 0, 0], max: [1, 1, 0] } : {})
    });
    return index;
  };
  const positions = accessor(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), "VEC3");
  const translations = accessor(new Float32Array([0, 0, 0, 3, 0, 0]), "VEC3");
  const times = accessor(new Float32Array([0, 2]), "SCALAR");
  const movement = accessor(new Float32Array([0, 1, 0, 0, 5, 0]), "VEC3");
  const document = {
    asset: { version: "2.0" },
    scene: 1,
    nodes: [
      { name: "unused", mesh: 0 },
      { name: "root", translation: [10, 0, 0], children: [2, 3] },
      {
        name: "joint",
        mesh: 0,
        translation: [0, 1, 0],
        extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: translations } } }
      },
      { name: "socket", translation: [0, 0, 2] }
    ],
    scenes: [{ nodes: [0] }, { nodes: [1] }],
    meshes: [{ primitives: [{ attributes: { POSITION: positions }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.5, 0.3, 0.1, 1] } }],
    extensionsRequired: ["EXT_mesh_gpu_instancing"],
    animations: [
      {
        name: "move",
        channels: [{ sampler: 0, target: { node: 2, path: "translation" } }],
        samplers: [{ input: times, output: movement, interpolation: "LINEAR" }]
      }
    ],
    buffers: [{ byteLength: 0 }],
    bufferViews: views,
    accessors
  };
  edit(document, accessor);
  if (document.images?.length) {
    const index = accessor(imageBytes, "SCALAR", 5121);
    document.images[0].bufferView = accessors[index].bufferView;
    delete document.images[0].uri;
    document.images[0].mimeType = "image/png";
  }
  document.buffers[0].byteLength = length;
  const binary = new Uint8Array(Math.ceil(length / 4) * 4);
  let at = 0;
  for (const chunk of chunks) {
    binary.set(chunk, at);
    at += chunk.length;
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(document));
  const json = new Uint8Array(Math.ceil(jsonBytes.length / 4) * 4).fill(32);
  json.set(jsonBytes);
  const glb = new Uint8Array(28 + json.length + binary.length),
    view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, glb.length, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  glb.set(json, 20);
  view.setUint32(20 + json.length, binary.length, true);
  view.setUint32(24 + json.length, 0x004e4942, true);
  glb.set(binary, 28 + json.length);
  return { glb, document, blob: new Blob([glb], { type: "model/gltf-binary" }) };
}

// Node 24.1's blob Range response excludes the last byte while advertising an
// inclusive Content-Range. Supply a spec-correct Blob reader, not relaxed IO checks.
export function blobFetch(blob) {
  return async (_url, init = {}) => {
    const range = new Headers(init.headers).get("Range")?.match(/bytes=(\d+)-(\d+)/);
    if (!range) return new Response(blob);
    const start = Number(range[1]),
      end = Number(range[2]);
    return new Response(await blob.slice(start, end + 1).arrayBuffer(), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${blob.size}`, "Content-Encoding": "identity" }
    });
  };
}
