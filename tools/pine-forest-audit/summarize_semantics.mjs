/** Read-only reduction of source RNA diagnostics; no material baking/export. */
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
const rawRoot = resolve(process.argv[2] ?? 'D:/data/opensourceModel/forest/audit-2026-11-14-independent/semantics');
const resultRoot = resolve(process.argv[3] ?? 'tools/pine-forest-audit/results-2026-11-14');
const read = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const rawBytes = await readFile(resolve(rawRoot, 'semantics.json'));
const source = JSON.parse(rawBytes);
const [summary, assets, usage, textures] = await Promise.all([
  'summary.json', 'assets.json', 'material-usage.json', 'textures.json'
].map(name => read(resolve(resultRoot, name))));
const pick = (value, keys) => Object.fromEntries(keys.filter(k => k in value).map(k => [k, value[k]]));
function recipe(name) {
  if (name === 'main_terrain') return 'Preserve path/river/tree_roots/sides spatial masks; bake static displacement and layered PBR or express existing native graph. UV tiling/detail and material blend need separate validation.';
  if (name === 'river_flow') return 'Preserve UV1/UV2, frame/flow and absorption intent; rebuild with existing native water/transparency. Static glTF PBR cannot encode procedural flow or volume.';
  if (name === 'pine_twig' || name === 'fir_twig') return 'Preserve full alpha + additive translucent lobe expression, tint/mask and normal. Test standard cutout plus native thin transmission against source; do not claim algebraic equivalence. Fir world-position variation needs native expression or a declared bake approximation.';
  if (['fern_02', 'grass_medium_01', 'moss_01', 'pine_cover'].includes(name)) return 'Preserve shader mix order, RGB mask and tinted translucent lobe; derive opacity from complete graph, not filename or image A. Candidate standard cutout + native thin transmission requires visual acceptance.';
  if (/^(pine|fir)_trunk/.test(name) || name === 'dead_tree') return 'Bake/express spatial two-BSDF blend, shared normal/bump and specular variation. A single automatic Principled export does not preserve both lobes.';
  if (name === 'tree_trunk') return 'PBR normal plus height-driven Bump: bake combined normal at validated texel density; keep source height offline.';
  if (/bark|dead_branches|sapling_branches/.test(name)) return 'PBR plus Displacement-output interpreted as BUMP: combine height/normal into validated normal or existing graph. Do not inflate geometry as if source used true displacement.';
  return 'Standard opaque PBR candidate; retain UV/sampler/colorspace and source IOR/specular, check exporter recognition and tangent basis. No automatic equivalence claim before fixture.';
}
const interesting = new Set(['ShaderNodeBsdfPrincipled', 'ShaderNodeBsdfTranslucent',
  'ShaderNodeBsdfTransparent', 'ShaderNodeMixShader', 'ShaderNodeAddShader',
  'ShaderNodeBump', 'ShaderNodeDisplacement', 'ShaderNodeAttribute',
  'ShaderNodeNewGeometry', 'ShaderNodeLightPath', 'ShaderNodeGroup']);
function describe(tree) {
  const inputEdges = new Map(tree.links.map(([node, socket, to, input]) => [`${to}/${input}`, { node, socket }]));
  return tree.nodes.filter(n => interesting.has(n.type)).map(n => ({
    node: n.name, type: n.type,
    ...(n.node_tree ? { group: n.node_tree.name } : {}),
    parameters: pick(n.parameters, ['attribute_name', 'space', 'uv_map', 'invert', 'is_active_output']),
    inputs: n.inputs.filter(s => s.identifier !== 'Weight').map(s => ({
      name: s.identifier, value: inputEdges.get(`${n.name}/${s.identifier}`) ?? s.default
    }))
  }));
}
const materials = source.materials.filter(m => summary.forest_materials.includes(m.name)).map(m => ({
  name: m.name,
  status: 'source parameters measured; conversion not implemented',
  displacement_method: m.parameters.displacement_method,
  backface_culling: m.parameters.use_backface_culling,
  transparent_shadows: m.parameters.use_transparent_shadow,
  graph_summary: describe(m.graph),
  dependencies: usage.find(u => u.name === m.name),
  recommended_processing: recipe(m.name),
  final_runtime_image_count: 'unknown', baked_error: 'unknown'
}));
const members = assets.filter(a => a.regular_render_placements > 0).map(a => {
  const object = source.objects.find(o => o.name === a.blender_object);
  return { object: a.blender_object, count: a.regular_render_placements,
    collections: a.source_collection, type: a.type, triangles: a.evaluated_triangles,
    materials: a.materials, matrix_world: object.matrix_world,
    camera_visibility: object.visibility.visible_camera,
    cycles_culling: pick(object.cycles, ['use_camera_cull', 'use_distance_cull']),
    object_material_override: object.material_slots.some(s => s.link === 'OBJECT'),
    baseline_policy: 'preserve literal Render graph member; never count removal as simplification',
    showcase_policy: a.type === 'library_or_helper' ? 'definition/display role requires explicit member manifest; no silent deletion' : 'preserve'
  };
});
const renderSettings = Object.fromEntries(Object.entries(source.scenes).map(([name, scene]) => [name, {
  frame: scene.frame, camera: scene.camera, render: pick(scene.render, [
    'engine', 'resolution_x', 'resolution_y', 'resolution_percentage', 'use_simplify',
    'simplify_subdivision_render', 'use_compositing', 'film_transparent']),
  cycles: pick(scene.cycles, ['device', 'samples', 'seed', 'use_animated_seed',
    'use_adaptive_sampling', 'adaptive_threshold', 'texture_limit_render',
    'use_camera_cull', 'camera_cull_margin', 'use_distance_cull',
    'max_bounces', 'transparent_max_bounces', 'dicing_rate', 'max_subdivisions']),
  view: scene.view_settings, layers: scene.view_layers
}]));
const report = {
  schema: 'pine-render-semantics-summary-v1', source_sha256: createHash('sha256').update(rawBytes).digest('hex'),
  raw_diagnostic: resolve(rawRoot, 'semantics.json'),
  raw_bytes: (await stat(resolve(rawRoot, 'semantics.json'))).size,
  scope: source.scope, render_settings: renderSettings,
  cameras: source.cameras.map(c => ({ name: c.name, matrix_world: c.matrix_world,
    data: pick(c.data, ['type', 'lens', 'sensor_width', 'sensor_height', 'sensor_fit',
      'shift_x', 'shift_y', 'clip_start', 'clip_end']), dof: c.dof })),
  forest_material_count: materials.length, materials,
  shader_groups: source.shader_groups.map(g => ({ name: g.name, nodes: describe(g) })),
  literal_ordinary_mesh_count: members.reduce((n, m) => n + m.count, 0), members,
  duplicate_file_alias_groups: textures.filter(t => t.datablocks.length > 1).map(t => ({
    path: t.path, datablocks: t.datablocks, source_semantics: t.source_semantics
  })),
  remaining: ['source displacement result', 'Cycles camera-cull effect', 'full reference pixels',
    'numeric shader baking/conversion', 'final typed runtime image count'],
  resources: await read(resolve(rawRoot, 'semantics-resources.json'))
};
await writeFile(resolve(resultRoot, 'render-semantics.json'), JSON.stringify(report, null, 2) + '\n');
console.log({ materials: materials.length, ordinaryMeshes: report.literal_ordinary_mesh_count,
  objectOverrides: members.filter(m => m.object_material_override).map(m => m.object) });
