/** Compile frozen Blender numeric branches to the existing native appearance IR.
 * Shared lookups/bakes are explicit source assets, never a second runtime VM.
 * Layered BRDFs use a declared parameter-mixture approximation; source graphs
 * and conversion differences remain in the output receipt for visual screening.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { hashFile, contentHash } from "../../engine/tools/asset-compiler-store.mjs";
import { resampleOfflineMipChain } from "../../engine/tools/offline-image-resample.mjs";
import { offlineMaterialInputs } from "../../engine/tools/offline-material-usage.mjs";

const [auxPath, outputArg] = process.argv.slice(2);
assert(auxPath && outputArg, "convert-forest-materials.mjs auxiliary.json new-output-directory");
const output = resolve(outputArg);
await mkdir(output);
await mkdir(join(output, "images"));
const json = async path => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
const source = await json(".local/pine-forest/source-v3/source-look.json");
const frozen = await json(".local/pine-forest/source-v3/materials.json");
const audited = await json("tools/pine-forest-audit/results-2026-11-14/textures.json");
const aux = await json(auxPath);
const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
const imageByName = new Map(audited.flatMap(t => t.datablocks.map(name => [name, t])));
const filter = resolve(".local/image-resample-build/image-resample.exe");
const filterReceipt = await json(filter + ".json");
assert.equal(await hashFile(filter), filterReceipt.binaryHash);
for (const [path, hash] of Object.entries(filterReceipt.inputs)) assert.equal(await hashFile(path), hash);
const images = [], textures = [], results = [], cache = new Map();
const files = new Map();
const reuseRoot = process.argv[4] ? resolve(process.argv[4]) : null;
const previous = reuseRoot ? (await json(join(reuseRoot, "materials.json"))).textures : [];
async function texture(path, semantic, { edge = 2048, alphaOnly = false, expected } = {}) {
  const key = JSON.stringify([resolve(path), semantic, edge, alphaOnly]);
  if (cache.has(key)) return cache.get(key);
  if (expected) assert.equal(await hashFile(path), expected);
  const prior = previous.find(r => resolve(r.input) === resolve(path) && r.semantic === semantic && r.edge === edge && r.alphaOnly === alphaOnly);
  if (prior) {
    assert.equal(await hashFile(join(reuseRoot, prior.uri)), prior.sha256);
    if (!files.has(prior.sha256)) {
      await copyFile(join(reuseRoot, prior.uri), join(output, prior.uri));
      files.set(prior.sha256, { uri: prior.uri, bytes: prior.bytes, width: prior.width, height: prior.height, sha256: prior.sha256 });
    }
    const image = images.push({ uri: prior.uri }) - 1;
    const index = textures.push({ source: image, sampler: 0 }) - 1;
    cache.set(key, index);
    results.push({ ...prior, texture: index, reused: true });
    return index;
  }
  const instance = sharp(path);
  const metadata = await instance.metadata();
  const raw = await instance.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(raw.info.channels, 4);
  const srgb = semantic.startsWith("color-");
  if (alphaOnly) {
    for (let i = 0; i < raw.data.length; i += 4) {
      raw.data[i + 3] = raw.data[i];
      raw.data[i] = raw.data[i + 1] = raw.data[i + 2] = 0;
    }
  }
  let mip = { width: raw.info.width, height: raw.info.height, rgba: raw.data };
  if (Math.max(mip.width, mip.height) > edge) {
    const scratch = join(output, `.resample-${cache.size}`);
    await mkdir(scratch);
    mip = resampleOfflineMipChain(filter, scratch, mip, srgb, semantic === "normal-xy")
      .find(m => Math.max(m.width, m.height) === edge);
    assert(mip, "Missing canonical texture candidate");
  }
  const encoded = await sharp(mip.rgba, { raw: { width: mip.width, height: mip.height, channels: 4 } }).png().toBuffer();
  const hash = contentHash(encoded), uri = `images/${hash}.png`;
  if (!files.has(hash)) {
    await writeFile(join(output, uri), encoded, { flag: "wx" });
    files.set(hash, { uri, bytes: encoded.length, width: mip.width, height: mip.height, sha256: hash });
  }
  const image = images.push({ uri }) - 1;
  const index = textures.push({ source: image, sampler: 0 }) - 1;
  cache.set(key, index);
  results.push({ input: path, inputSha256: await hashFile(path), inputBytes: (await readFile(path)).length,
    sourceDepth: metadata.depth, semantic, alphaOnly, edge, texture: index, ...files.get(hash) });
  console.log("FOREST_TEXTURE", basename(path), edge, semantic, encoded.length);
  return index;
}

class Graph {
  nodes = [];
  outputs = {};
  add(node) { this.nodes.push(node); return this.nodes.length - 1; }
  c(value) { const v = typeof value === "number" ? [value] : value; return this.add({ kind: "constant", width: v.length, value: v }); }
  input(name, width, domain = "surface", coordinateDomain) {
    return this.add({ kind: "input", name, width, domain, ...(coordinateDomain ? { coordinateDomain } : {}),
      range: { low: name === "vertexColor" ? 0 : -3.4028234663852886e38, high: name === "vertexColor" ? 1 : 3.4028234663852886e38 } });
  }
  sw(ref, channels) { return this.add({ kind: "swizzle", source: ref, channels, width: channels.length }); }
  combine(refs) { return this.add({ kind: "combine", sources: refs, width: refs.reduce((sum, r) => sum + this.nodes[r].width, 0) }); }
  op(op, ...args) { return this.add({ kind: "operation", op, args, width: Math.max(...args.map(r => this.nodes[r].width)) }); }
  clamp(value) { return this.op("clamp", value, this.c(0), this.c(1)); }
  scalar(value) { return this.nodes[value].width === 1 ? value : this.op("add", this.op("add", this.op("multiply", this.sw(value, [0]), this.c(.2126)), this.op("multiply", this.sw(value, [1]), this.c(.7152))), this.op("multiply", this.sw(value, [2]), this.c(.0722))); }
  rgb(value) { return this.nodes[value].width === 1 ? this.combine([value, value, value]) : this.sw(value, [0, 1, 2]); }
  tex(index, semantic, uv, decode = semantic.startsWith("color-") ? "srgb-rgb" : "linear-rgb") {
    return this.add({ kind: "texture", width: 4, uv, binding: { texture: index, semantic, decode,
      range: { low: 0, high: 1 }, fallback: semantic === "normal-xy" ? [.5, .5, 1, 1] : [1, 1, 1, 1] } });
  }
  normalize(vector) {
    const square = this.op("multiply", vector, vector);
    const sum = this.op("add", this.op("add", this.sw(square, [0]), this.sw(square, [1])), this.sw(square, [2]));
    return this.op("divide", vector, this.op("sqrt", this.op("max", sum, this.c(1e-12))));
  }
}

const materialReceipts = [], materials = [];
for (const entry of frozen.filter(m => m.publish)) {
  const name = entry.name;
  if (name === "river_flow") {
    materialReceipts.push({ material: name, status: "requires_independent_transmission_provider",
      reason: "Current glTF parser and CanonicalMaterial explicitly reject refraction; preserve source water recipe, never replace it with opaque PBR" });
    continue;
  }
  const graph = new Graph(), memo = new Map(), differences = [];
  const root = source.materials.find(m => m.name === name).graph;
  const uv0 = graph.input("uv0", 2, "surface", "uv0");
  const uv1 = () => graph.input("uv1", 2, "surface", "uv1");
  const unflip = uv => graph.combine([graph.sw(uv, [0]), graph.op("subtract", graph.c(1), graph.sw(uv, [1]))]);
  const blenderUv = unflip(uv0);
  const link = (tree, node, id) => tree.links.find(([, , to, socket]) => to === node.name && socket === id);
  const nodeByName = (tree, n) => { const found = tree.nodes.find(node => node.name === n); assert(found, n); return found; };
  const socket = (node, id) => { const found = node.inputs.find(s => s.identifier === id); assert(found, `${name}/${node.name}/${id}`); return found; };
  const input = async (tree, node, id, context) => {
    const from = link(tree, node, id);
    return from ? value(tree, nodeByName(tree, from[0]), from[1], context) : graph.c(socket(node, id).default);
  };
  const imageDescriptor = node => { const descriptor = imageByName.get(node.image.name); assert(descriptor, node.image.name); return descriptor; };
  const imageCoords = async (tree, node, context) => {
    if (node.parameters.projection === "BOX") {
      if (!differences.includes("BOX uses finite dominant-axis UV1 charts; smooth transition and blend=1 require visual qualification")) differences.push("BOX uses finite dominant-axis UV1 charts; smooth transition and blend=1 require visual qualification");
      const scale = name === "dead_tree" ? [.1, 1] : [1.4, .7];
      return unflip(graph.op("multiply", unflip(uv1()), graph.c(scale)));
    }
    const from = link(tree, node, "Vector");
    return from ? unflip(await value(tree, nodeByName(tree, from[0]), from[1], context)) : uv0;
  };
  const normalOverride = async (tree, node, context, override) => {
    let normalNode = node;
    if (node.type === "ShaderNodeBump") {
      const from = link(tree, node, "Normal");
      normalNode = nodeByName(tree, from[0]);
    }
    const from = link(tree, normalNode, "Color");
    const imageNode = nodeByName(tree, from[0]);
    const semantic = override.semantic ?? "normal-xy";
    const sampled = graph.tex(await texture(override.path, semantic, { expected: override.sha256 }), semantic, await imageCoords(tree, imageNode, context));
    return graph.op("subtract", graph.op("multiply", graph.rgb(sampled), graph.c(2)), graph.c(1));
  };
  async function value(tree, node, output, context = {}) {
    const key = `${tree.name}/${node.name}/${output}/${context.key ?? ""}`;
    if (memo.has(key)) return memo.get(key);
    const p = node.parameters;
    const get = id => input(tree, node, id, context);
    let ref;
    const override = aux.normal_overrides[name]?.[node.name];
    if (override) ref = await normalOverride(tree, node, context, override);
    else if (node.type === "NodeReroute") {
      const from = tree.links.find(([, , target]) => target === node.name);
      ref = await value(tree, nodeByName(tree, from[0]), from[1], context);
    } else if (node.type === "NodeGroupInput") {
      ref = await input(context.parentTree, context.groupNode, output, context.parentContext);
    } else if (node.type === "ShaderNodeGroup") {
      const nested = source.shader_groups.find(g => g.name === node.node_tree.name);
      const groupOutput = nested.nodes.find(n => n.type === "NodeGroupOutput" && n.parameters.is_active_output);
      ref = await input(nested, groupOutput, output, { key, parentTree: tree, groupNode: node, parentContext: context });
    } else if (node.type === "ShaderNodeUVMap" || node.type === "ShaderNodeAttribute" && p.attribute_name === "UVMap" || node.type === "ShaderNodeTexCoord" && output === "UV") {
      ref = graph.combine([blenderUv, graph.c(0)]);
    } else if (node.type === "ShaderNodeTexCoord" && output === "Generated" && name === "main_terrain") {
      ref = graph.combine([blenderUv, graph.c(0)]);
    } else if (node.type === "ShaderNodeAttribute" && ["path", "river"].includes(p.attribute_name)) {
      const scalar = graph.sw(unflip(uv1()), [p.attribute_name === "path" ? 0 : 1]);
      ref = output === "Fac" ? scalar : graph.rgb(scalar);
    } else if (node.type === "ShaderNodeVertexColor") {
      const color = graph.input("vertexColor", 3, "geometry");
      ref = output === "Alpha" ? graph.c(1) : color;
    } else if (node.type === "ShaderNodeMapping") {
      const vector = await get("Vector"), scale = socket(node, "Scale").default, offset = socket(node, "Location").default;
      const rotation = socket(node, "Rotation").default;
      assert(rotation.every(v => v === 0), "Mapping rotation requires explicit conversion");
      ref = graph.op("add", graph.op("multiply", vector, graph.c(scale)), graph.c(offset));
    } else if (node.type === "ShaderNodeTexImage") {
      const descriptor = imageDescriptor(node);
      const isAlpha = /_alpha\.png$/.test(descriptor.path) || ["moss_01", "pine_cover", "fir_twig"].includes(name) && /_mask(?:01)?\.png$/.test(descriptor.path);
      const srgb = descriptor.source_semantics[0] === "sRGB";
      const semantic = isAlpha ? "data-rgba" : /(?:_nor_gl|_normal)\.(?:png|jpg)$/.test(descriptor.path) ? "normal-xy" : srgb ? "color-rgba" : "data-rgb";
      const edge = isAlpha || /_mask/.test(descriptor.path) ? 4096 : /_rough/.test(descriptor.path) ? 1024 : 2048;
      const index = await texture(descriptor.path, semantic, { edge, alphaOnly: isAlpha, expected: descriptor.sha256 });
      const sampled = graph.tex(index, semantic, await imageCoords(tree, node, context), isAlpha ? "linear-alpha" : srgb ? "srgb-rgb" : "linear-rgb");
      ref = isAlpha ? graph.sw(sampled, [3]) : output === "Alpha" ? graph.sw(sampled, [3]) : graph.rgb(sampled);
    } else if (node.type === "ShaderNodeNormalMap") {
      if (!socket(node, "Strength").linked && socket(node, "Strength").default === 0) {
        ref = graph.c([0, 0, 1]);
      } else {
        const color = graph.rgb(await get("Color")), strength = graph.scalar(await get("Strength"));
        const signed = graph.op("subtract", graph.op("multiply", color, graph.c(2)), graph.c(1));
        ref = graph.combine([graph.op("multiply", graph.sw(signed, [0, 1]), strength), graph.sw(signed, [2])]);
      }
    } else if (node.type === "ShaderNodeHueSaturation") {
      const color = graph.rgb(await get("Color")), hue = socket(node, "Hue").default;
      assert(Math.abs(hue - .5) < 1e-6, "Non-neutral HSV hue needs a qualified bake");
      const maximum = graph.op("max", graph.op("max", graph.sw(color, [0]), graph.sw(color, [1])), graph.sw(color, [2]));
      const adjusted = graph.op("max", graph.op("multiply", graph.op("add", maximum,
        graph.op("multiply", graph.op("subtract", color, maximum), graph.scalar(await get("Saturation")))), graph.scalar(await get("Value"))), graph.c(0));
      ref = graph.op("mix", color, adjusted, graph.scalar(await get("Fac")));
    } else if (node.type === "ShaderNodeMath") {
      const operations = { MULTIPLY: "multiply", ADD: "add", SUBTRACT: "subtract", DIVIDE: "divide", MAXIMUM: "max", MINIMUM: "min" };
      assert(operations[p.operation], p.operation);
      ref = graph.op(operations[p.operation], graph.scalar(await get("Value")), graph.scalar(await get("Value_001")));
      if (p.use_clamp) ref = graph.clamp(ref);
    } else if (node.type === "ShaderNodeInvert") {
      ref = graph.op("mix", graph.rgb(await get("Color")), graph.op("subtract", graph.c(1), graph.rgb(await get("Color"))), graph.scalar(await get("Fac")));
    } else if (node.type === "ShaderNodeMix") {
      assert(p.data_type === "RGBA", "Only source color Mix has been qualified");
      let factor = graph.scalar(await get("Factor_Float"));
      if (p.clamp_factor) factor = graph.clamp(factor);
      const a = graph.rgb(await get("A_Color")), b = graph.rgb(await get("B_Color"));
      const combined = p.blend_type === "MULTIPLY" ? graph.op("multiply", a, b) : b;
      assert(["MULTIPLY", "MIX"].includes(p.blend_type), p.blend_type);
      ref = graph.op("mix", a, combined, factor);
      if (p.clamp_result) ref = graph.clamp(ref);
    } else if (node.type === "ShaderNodeValToRGB" && name === "fir_twig") {
      const lookup = aux.world_lookup;
      const world = graph.input("worldPosition", 3, "surface", "world");
      const xy = graph.combine([graph.sw(world, [0]), graph.op("multiply", graph.sw(world, [2]), graph.c(-1))]);
      const uv = unflip(graph.op("divide", graph.op("add", xy, graph.c([128, 128])), graph.c(256)));
      const tex = graph.tex(await texture(lookup.path, "data-rgb", { edge: 1024, expected: lookup.sha256 }), "data-rgb", uv);
      ref = output === "Alpha" ? graph.c(1) : graph.rgb(graph.sw(tex, [0]));
      differences.push("Fir source 3D world tint uses a declared 8m-height 2D lookup slice; vertical noise variation approximated");
    } else if (node.type === "ShaderNodeRGBCurve") {
      const curve = aux.curve_overrides[name]?.[node.name];
      assert(curve, "Missing Blender-baked curve");
      const sampleNode = nodeByName(tree, curve.sample_node);
      ref = graph.rgb(graph.tex(await texture(curve.path, "color-rgba", { expected: curve.sha256 }), "color-rgba", await imageCoords(tree, sampleNode, context)));
    } else {
      throw new Error(`Unsupported numeric source ${name}/${node.name}/${node.type}/${output}`);
    }
    memo.set(key, ref);
    return ref;
  }
  async function shader(tree, node, context = {}) {
    const get = id => input(tree, node, id, context);
    if (node.type === "ShaderNodeGroup") {
      const nested = source.shader_groups.find(g => g.name === node.node_tree.name);
      const out = nested.nodes.find(n => n.type === "NodeGroupOutput" && n.parameters.is_active_output);
      const from = nested.links.find(([, , target, id]) => target === out.name && id === "Output_7");
      return shader(nested, nodeByName(nested, from[0]), { key: node.name, parentTree: tree, groupNode: node, parentContext: context });
    }
    if (node.type === "ShaderNodeBsdfPrincipled") {
      return { baseColor: graph.rgb(await get("Base Color")), alpha: graph.scalar(await get("Alpha")),
        roughness: graph.scalar(await get("Roughness")), metallic: graph.scalar(await get("Metallic")),
        ior: graph.scalar(await get("IOR")), specularWeight: graph.op("multiply", graph.scalar(await get("Specular IOR Level")), graph.c(2)),
        normalTS: link(tree, node, "Normal") ? await get("Normal") : graph.c([0, 0, 1]) };
    }
    if (node.type === "ShaderNodeMixShader") {
      const left = link(tree, node, "Shader"), right = link(tree, node, "Shader_001");
      const a = await shader(tree, nodeByName(tree, left[0]), context), b = await shader(tree, nodeByName(tree, right[0]), context);
      const f = graph.clamp(graph.scalar(await get("Fac")));
      differences.push("Mixed BSDF lobes use a single PBR parameter mixture; not a BRDF-mixture identity");
      return Object.fromEntries(Object.keys(a).map(field => [field, graph.op("mix", a[field], b[field], f)]));
    }
    throw new Error(`Unsupported source shader ${name}/${node.name}/${node.type}`);
  }
  let fields;
  if (["pine_twig", "fir_twig", "moss_01", "pine_cover", "fern_02", "grass_medium_01"].includes(name)) {
    let tree = root, context = {};
    if (name === "grass_medium_01") {
      const group = root.nodes.find(n => n.type === "ShaderNodeGroup");
      tree = source.shader_groups.find(g => g.name === group.node_tree.name);
      context = { key: group.name, parentTree: root, groupNode: group, parentContext: {} };
    }
    const p = tree.nodes.find(n => n.type === "ShaderNodeBsdfPrincipled");
    fields = await shader(tree, p, context);
    let alpha = fields.alpha;
    if (name === "moss_01") {
      alpha = graph.scalar(await value(tree, nodeByName(tree, "Image Texture.002"), "Color", context));
    } else if (name === "pine_cover") {
      alpha = graph.op("subtract", graph.c(1), graph.scalar(await value(tree, nodeByName(tree, "Image Texture.003"), "Color", context)));
    }
    fields.alpha = alpha;
    const translucent = tree.nodes.find(n => n.type === "ShaderNodeBsdfTranslucent");
    let trans = graph.rgb(await input(tree, translucent, "Color", context));
    if (name === "pine_twig") trans = graph.op("multiply", trans, graph.c(.5));
    else if (name === "fir_twig") {
      const mix = nodeByName(tree, "Mix Shader");
      const weight = graph.clamp(graph.scalar(await input(tree, mix, "Fac", context)));
      const opacity = graph.op("multiply", alpha, graph.op("subtract", graph.c(1),
        graph.op("multiply", graph.op("subtract", graph.c(1), alpha), graph.op("subtract", graph.c(1), weight))));
      fields.baseColor = graph.op("multiply", fields.baseColor, graph.op("divide", graph.op("multiply", alpha, alpha), graph.op("max", opacity, graph.c(1 / 255))));
      fields.alpha = opacity;
      trans = graph.op("multiply", trans, graph.op("multiply", alpha, weight));
      differences.push("Fir outer alpha and inner mixed opacity contracted before filtering; world tint uses the explicit 2D field approximation");
    } else if (["fern_02", "grass_medium_01"].includes(name)) {
      const mix = tree.nodes.find(n => n.type === "ShaderNodeMixShader");
      const weight = graph.clamp(graph.scalar(await input(tree, mix, "Fac", context)));
      const opacity = graph.op("subtract", graph.c(1), graph.op("multiply", graph.op("subtract", graph.c(1), alpha), graph.op("subtract", graph.c(1), weight)));
      fields.baseColor = graph.op("multiply", fields.baseColor, graph.op("divide", graph.op("multiply", alpha, graph.op("subtract", graph.c(1), weight)), graph.op("max", opacity, graph.c(1 / 255))));
      fields.alpha = opacity;
      trans = graph.op("multiply", trans, weight);
      differences.push("Closure mean opacity and reflected/translucent energy contract before mip filtering; source stochastic paths are not reproduced");
    }
    fields.translucencyColor = graph.op("divide", trans, graph.op("max", fields.alpha, graph.c(1 / 255)));
    fields.translucencyWeight = graph.c(1);
  } else if (name === "main_terrain") {
    // Group outputs retain each full-resolution tiling layer and two masks.
    async function terrainShader(tree, node, context = {}) {
      if (node.type === "ShaderNodeGroup") {
        const nested = source.shader_groups.find(g => g.name === node.node_tree.name);
        const principled = nested.nodes.find(n => n.type === "ShaderNodeBsdfPrincipled");
        return shader(nested, principled, { key: node.name, parentTree: tree, groupNode: node, parentContext: context });
      }
      const a = link(tree, node, "Shader"), b = link(tree, node, "Shader_001");
      const left = await terrainShader(tree, nodeByName(tree, a[0]), context), right = await terrainShader(tree, nodeByName(tree, b[0]), context);
      const factor = graph.clamp(graph.scalar(await input(tree, node, "Fac", context)));
      return Object.fromEntries(Object.keys(left).map(key => [key, graph.op("mix", left[key], right[key], factor)]));
    }
    const output = root.nodes.find(n => n.type === "ShaderNodeOutputMaterial" && n.parameters.is_active_output);
    fields = await terrainShader(root, nodeByName(root, link(root, output, "Surface")[0]));
    differences.push("Terrain keeps 150x/22x/20x texture tiling and independent path/river masks; mixed BRDF parameters are an approximation");
  } else {
    const output = root.nodes.find(n => n.type === "ShaderNodeOutputMaterial" && n.parameters.is_active_output);
    fields = await shader(root, nodeByName(root, link(root, output, "Surface")[0]));
  }
  const zero = graph.c(0), one = graph.c(1);
  graph.outputs = { ...fields, normalTS: graph.normalize(fields.normalTS), occlusion: one,
    emissive: graph.c([0, 0, 0]), specularColor: graph.c([1, 1, 1]), coatWeight: zero,
    coatRoughness: zero, coatNormalTS: graph.c([0, 0, 1]) };
  const masked = fields.translucencyColor !== undefined;
  const material = { name, doubleSided: true, alphaMode: masked ? "MASK" : "OPAQUE",
    ...(masked ? { alphaCutoff: .5 } : {}),
    pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 1 },
    extras: { eengineAppearance: { version: 1, normalUvSet: 0, nodes: graph.nodes, outputs: graph.outputs },
      pineSource: { material: name, vertexColorLayer: root.nodes.find(n => n.type === "ShaderNodeVertexColor")?.parameters.layer_name,
        differences: [...new Set(differences)] } } };
  materials.push(material);
  materialReceipts.push({ material: name, status: "numeric_graph_converted_visual_screen_pending", nodes: graph.nodes.length,
    differences: [...new Set(differences)], normalOverrides: aux.normal_overrides[name] ?? null });
  await writeFile(join(output, "progress.json"), JSON.stringify({ materials: materialReceipts, textures: results }, null, 2));
  // Actual canonical compiler validates widths, samples, normal basis and all
  // outputs now; source unsupported branches cannot silently default away.
  offlineMaterialInputs({ materials: [material], images, textures,
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] });
  console.log("FOREST_MATERIAL", name, graph.nodes.length);
}
const document = { asset: { version: "2.0" }, images, textures,
  samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }], materials };
await writeFile(join(output, "materials.gltf.json"), JSON.stringify(document, null, 2));
await writeFile(join(output, "materials.json"), JSON.stringify({ schema: "pine-forest-material-source-v1", materials: materialReceipts,
  textures: results, uniqueFiles: [...files.values()], filter: filterReceipt,
  status: "converted_visual_and_product_verification_pending", unknownReleaseBytes: true }, null, 2));
console.log("FOREST_MATERIALS_DONE", materials.length, files.size);
