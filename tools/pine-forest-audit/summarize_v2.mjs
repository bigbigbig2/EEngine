/** Derive inventories from fresh Blender artifacts; no asset conversion. */
import { readFile, writeFile, mkdir, readdir, open, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { resolve, basename } from 'node:path';

const input = resolve(process.argv[2] ?? 'D:/data/opensourceModel/forest/audit-2026-11-14-independent');
const output = resolve(process.argv[3] ?? 'tools/pine-forest-audit/results-2026-11-14');
await mkdir(output, { recursive: true });
const read = async name => JSON.parse((await readFile(resolve(input, name), 'utf8')).replace(/^\uFEFF/, ''));
const save = (name, data) => writeFile(resolve(output, name), JSON.stringify(data, null, 2) + '\n');
const structure = await read('structure.json'), full = await read('census-final/full.json'), layout = await read('census-final/layout.json');
const objects = new Map(structure.objects.map(o => [o.name, o]));
const groups = new Map(structure.groups.map(g => [g.name, g]));
const materials = new Map(structure.materials.map(m => [m.name, m]));
const images = new Map(structure.images.map(i => [i.name, i]));
const digest = async file => {
  const h = createHash('sha256');
  for await (const part of createReadStream(file)) h.update(part);
  return h.digest('hex');
};
function dependencies(graph, role) {
  const found = new Map(), seen = new Set();
  function socket(tree, nodeName, outId, ctx = null) {
    const key = `${ctx?.key ?? ''}/${tree.name}/${nodeName}/${outId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const node = tree.nodes.find(n => n.name === nodeName);
    if (!node) throw new Error(`Unresolved graph node ${tree.name}/${nodeName}`);
    if (node.type === 'ShaderNodeTexImage' && node.image) {
      const row = found.get(node.image.name) ?? { image: node.image.name, outputs: [], nodes: [] };
      if (!row.outputs.includes(outId)) row.outputs.push(outId);
      row.nodes.push(`${tree.name}/${node.name}`);
      found.set(node.image.name, row);
    }
    if (node.type === 'NodeGroupInput') {
      if (ctx) for (const link of ctx.tree.links.filter(l => l[2] === ctx.node && l[3] === outId))
        socket(ctx.tree, link[0], link[1], ctx.parent);
      return;
    }
    if (node.type === 'ShaderNodeGroup') {
      const child = groups.get(node.node_tree?.name);
      if (!child) throw new Error(`Missing shader group ${node.node_tree?.name}`);
      const next = { tree, node: node.name, parent: ctx, key };
      for (const out of child.nodes.filter(n => n.type === 'NodeGroupOutput' && n.is_active_output))
        for (const link of child.links.filter(l => l[2] === out.name && l[3] === outId))
          socket(child, link[0], link[1], next);
      return;
    }
    for (const link of tree.links.filter(l => l[2] === nodeName)) socket(tree, link[0], link[1], ctx);
  }
  if (graph) for (const out of graph.nodes.filter(n => /OutputMaterial|OutputWorld/.test(n.type) && n.is_active_output))
    for (const link of graph.links.filter(l => l[2] === out.name && (role === 'all' || l[3] === role)))
      socket(graph, link[0], link[1]);
  return [...found.values()];
}
const materialUsage = structure.materials.map(m => ({ name: m.name,
  surface: dependencies(m.graph, 'Surface'), displacement: dependencies(m.graph, 'Displacement'),
  volume: dependencies(m.graph, 'Volume'), backface: m.backface }));
await save('material-usage.json', materialUsage);
const usage = new Map(materialUsage.map(m => [m.name, m]));
const pathsFor = (mats, roles = ['surface','displacement','volume']) => [...new Set(mats.flatMap(name =>
  roles.flatMap(role => (usage.get(name)?.[role] ?? []).map(r => images.get(r.image)?.path.toLowerCase())).filter(Boolean)))];
const placedCounts = {}, meshCounts = {}, regular = {}, materialTriangleTotals = {}, objectMaterialTotals = {}, objectVertices = {}, matrixStats = { count: 0, nonfinite: 0, singular: 0, mirrored: 0, shear: 0 };
const matrixDigest = matrix => {
  const bytes=Buffer.alloc(64);matrix.flat().forEach((v,i)=>bytes.writeFloatLE(v,i*4));
  return createHash('sha256').update(bytes).digest('hex');
};
const rootMatrices=new Map();
const transformCheck={layout_roots:0,matched:0,duplicate_layout_keys:0,missing:0,different:0,remaining:0};
for await(const line of createInterface({input:createReadStream(resolve(input,'census-final/layout-placements.jsonl'))})) {
  const row=JSON.parse(line),pid=row.persistent_id.filter(v=>v!==2147483647);
  if(row.parent!=='terrain_main'||pid.length!==1)continue;
  const key=row.object+':'+pid[0];
  if(rootMatrices.has(key))transformCheck.duplicate_layout_keys++;
  rootMatrices.set(key,matrixDigest(row.matrix));transformCheck.layout_roots++;
}
for await (const line of createInterface({ input: createReadStream(resolve(input, 'census-final/full-placements.jsonl')) })) {
  const parsed = JSON.parse(line);
  const authoredPid=parsed.persistent_id.filter(v=>v!==2147483647);
  if(parsed.parent==='terrain_main'&&authoredPid.length===1) {
    const key=parsed.object+':'+authoredPid[0],prior=rootMatrices.get(key);
    if(prior===undefined)transformCheck.missing++;
    else {if(prior!==matrixDigest(parsed.matrix))transformCheck.different++;else transformCheck.matched++;rootMatrices.delete(key);}
  }
  if (parsed.mesh === null) continue;
  const r = parsed, mesh = full.meshes[r.mesh];
  objectVertices[r.object] = (objectVertices[r.object] ?? 0) + mesh.vertices;
  meshCounts[r.mesh] = (meshCounts[r.mesh] ?? 0) + 1;
  if (!r.instance) regular[r.object] = (regular[r.object] ?? 0) + 1;
  const pid = r.persistent_id.filter(v => v !== 2147483647);
  const expectedDepth = /^(pine_\d+|silver_fir_\d+|(?:pine|fir)_sapling_medium_\w+)$/.test(r.object) ? 2 : 1;
  if (r.parent === 'terrain_main' && pid.length === expectedDepth) {
    placedCounts[r.object] = (placedCounts[r.object] ?? 0) + 1;
  }
  const om = objectMaterialTotals[r.object] ??= {};
  for (const [mat, triangles] of Object.entries(mesh.materials)) {
    materialTriangleTotals[mat] = (materialTriangleTotals[mat] ?? 0) + triangles;
    om[mat] = (om[mat] ?? 0) + triangles;
  }
  matrixStats.count++;
  const a = r.matrix, cols = [0,1,2].map(i => [a[0][i], a[1][i], a[2][i]]);
  const dot = (x,y) => x.reduce((sum,v,i) => sum + v*y[i],0), lens = cols.map(c => Math.sqrt(dot(c,c)));
  const det = cols[0][0]*(cols[1][1]*cols[2][2]-cols[1][2]*cols[2][1])-cols[1][0]*(cols[0][1]*cols[2][2]-cols[0][2]*cols[2][1])+cols[2][0]*(cols[0][1]*cols[1][2]-cols[0][2]*cols[1][1]);
  if (!a.flat().every(Number.isFinite)) matrixStats.nonfinite++;
  if (Math.abs(det) < 1e-12) matrixStats.singular++;
  if (det < 0) matrixStats.mirrored++;
  if ([[0,1],[0,2],[1,2]].some(([i,j]) => Math.abs(dot(cols[i],cols[j])) > lens[i]*lens[j]*1e-5)) matrixStats.shear++;
}
transformCheck.remaining=rootMatrices.size;
function kind(name) {
  if (/^(pine_\d+|silver_fir_\d+)$/.test(name)) return 'large_tree';
  if (/sapling/.test(name)) return 'sapling';
  if (/moss_patch/.test(name)) return 'moss';
  if (/grass_medium/.test(name)) return 'grass';
  if (/fern/.test(name)) return 'fern';
  if (/cover/.test(name)) return 'ground_cover';
  if (/rock/.test(name)) return 'rock';
  if (/montaigle/.test(name)) return 'ruin';
  if (/dead_tree|tree_trunk/.test(name)) return 'dead_tree_stump';
  if (/tree_roots/.test(name)) return 'roots';
  if (/dry_branches/.test(name)) return 'dead_branch';
  if (name === 'terrain_main') return 'terrain';
  if (name === 'river_water') return 'water';
  return 'library_or_helper';
}
const fileStats = new Map();
for (const i of structure.images) {
  const key = i.path.toLowerCase();
  if (!i.bytes || fileStats.has(key)) continue;
  const f = await open(i.path, 'r');
  let dims = 'unknown';
  try {
    const b = Buffer.alloc(32); await f.read(b, 0, 32, 0);
    if (b.readUInt32BE(0) === 0x89504e47) dims = [b.readUInt32BE(16), b.readUInt32BE(20)];
    if (b[0]===255 && b[1]===216) dims = 'unknown';
  } finally { await f.close(); }
  fileStats.set(key, { path: i.path, bytes: i.bytes, sha256: await digest(i.path), dimensions: dims,
    datablocks: [], source_semantics: [] });
}
for (const i of structure.images) {
  const f = fileStats.get(i.path.toLowerCase());
  if (f) { f.datablocks.push(i.name); if (!f.source_semantics.includes(i.colorspace)) f.source_semantics.push(i.colorspace); }
}
const inventory = [];
for (const obj of structure.objects) {
  const evalRow = full.objects[obj.name], raw = structure.meshes[obj.data];
  const roots = layout.root_placements[obj.name] ?? 0;
  const evaluated = evalRow ? (roots && /large_tree|sapling/.test(kind(obj.name)) ? evalRow.logical_triangles / roots : full.meshes[evalRow.meshes[0]].triangles) : 'unknown';
  const matNames = evalRow ? [...new Set(evalRow.meshes.flatMap(id => Object.keys(full.meshes[id].materials)))] : obj.materials.filter(Boolean);
  const paths = pathsFor(matNames);
  const procedure = kind(obj.name);
  const rec = procedure === 'large_tree' || procedure === 'sapling' ? 'wood attribute simplification; needle/twig connected-piece candidates; retain original Exact baseline' :
    procedure === 'water' ? 'bake static surface and flow coordinates; EEngine water appearance' :
    procedure === 'terrain' ? 'bake deformation and material blend; spatial mesh pieces only after measured need' :
    ['moss','grass','fern','ground_cover'].includes(procedure) ? 'preserve placements; prototype candidates and coverage; no rescatting' :
    ['rock','ruin','dead_tree_stump','roots','dead_branch'].includes(procedure) ? 'original LOD candidate + attribute-aware meshoptimizer' : 'resolve render-visible library/helper policy; do not publish by data-block existence';
  let prototypeBounds = 'unknown';
  let componentReport;
  if ((await readdir(input)).includes(`components-${obj.name}.json`)) componentReport = await read(`components-${obj.name}.json`);
  const protoPath = (await readdir(input)).find(f => f === `prototype-${obj.name}.json` || f === `components-${obj.name}.json`);
  if (protoPath) prototypeBounds = (await read(protoPath)).bounds?.size ?? 'unknown';
  else if (evalRow?.meshes.length === 1) { const b=full.meshes[evalRow.meshes[0]].local_bounds; prototypeBounds=[0,1,2].map(i=>Math.max(...b.map(c=>c[i]))-Math.min(...b.map(c=>c[i]))); }
  inventory.push({ asset_id: `blender:${obj.name}`, blender_object: obj.name,
    source_collection: obj.collections, type: procedure, blender_type: obj.type,
    raw_triangles: raw?.triangles ?? (obj.type==='CURVE' ? 0 : 'unknown'),
    evaluated_triangles: evaluated, instances: roots, regular_render_placements: regular[obj.name] ?? 0,
    evaluated_vertices: evalRow ? objectVertices[obj.name] / (roots && /large_tree|sapling/.test(procedure) ? roots : evalRow.placements) : 'unknown',
    internal_mesh_placements_per_prototype: roots && evalRow ? (evalRow.placements-(regular[obj.name]??0))/roots : 'unknown',
    pre_final_realize_mesh_placements: componentReport?.mesh_placements ?? 'unknown',
    pre_final_realize_unique_component_triangles: componentReport?.unique_triangles ?? 'unknown',
    pre_final_realize_logical_triangles: componentReport?.logical_triangles ?? 'unknown',
    instanced_triangles: evalRow?.logical_triangles ?? 'unknown',
    materials: matNames, texture_bytes: paths.reduce((sum,p) => sum+(fileStats.get(p)?.bytes ?? 0), 0),
    texture_paths: paths, original_lod: obj.name.match(/lod\d+/)?.[0] ?? (/proxy/.test(obj.name) ? 'proxy' : 'none_declared'),
    recommended_processing: rec, target_triangles: 'unknown', expected_size: 'unknown',
    bounds_metres: prototypeBounds, risk: obj.type==='CURVE' ? 'GN, generic UV attributes, material conversion; shader displacement excluded' : 'verify attributes, authored LOD identity and material conversion',
    evaluated_status: evalRow ? 'measured_render_depsgraph' : 'unknown_not_mesh_in_main_render',
    triangles_by_material_per_prototype: Object.fromEntries(Object.entries(objectMaterialTotals[obj.name]??{}).map(([mat,t])=>[mat,roots&&/large_tree|sapling/.test(procedure)?t/roots:t/(evalRow?.placements??1)])),
    render_mesh_ids: evalRow?.meshes ?? [] });
}
const literalMaterials = Object.keys(materialTriangleTotals), forestMaterials = [...new Set(inventory.filter(r => r.instances || ['terrain','water','ruin'].includes(r.type) || /hand_placed/.test(r.blender_object)).flatMap(r => r.materials))];
const literalPaths = new Set(pathsFor(literalMaterials)), forestPaths = new Set(pathsFor(forestMaterials));
const forestSurfacePaths = new Set(pathsFor(forestMaterials,['surface']));
for(const [key,row] of fileStats) Object.assign(row,{literal_render_shader_dependency:literalPaths.has(key),forest_shader_dependency:forestPaths.has(key),forest_surface_dependency:forestSurfacePaths.has(key)});
const categories = {};
for(const row of inventory) {
  const cat=categories[row.type]??={external_scatter_placements:0,logical_triangles:0,render_source_objects:0};
  cat.external_scatter_placements+=row.instances;
  if(typeof row.instanced_triangles==='number')cat.logical_triangles+=row.instanced_triangles;
  if(row.evaluated_status==='measured_render_depsgraph')cat.render_source_objects++;
}
const errors=[];
for(const [name,count] of Object.entries(placedCounts)) if(layout.root_placements[name] !== count) errors.push({name,full:count,layout:layout.root_placements[name]});
const summary={schema:'pine-independent-summary-v2',scope:full.scope,
  full:Object.fromEntries(Object.entries(full).filter(([k])=>!['meshes','objects'].includes(k))),
  render_unique_mesh_identities:Object.keys(full.meshes).length,
  layout:{root_placements:layout.root_placements,root_count:Object.values(layout.root_placements).reduce((a,b)=>a+b,0),mesh_placements:layout.mesh_placements,logical_triangles:layout.logical_triangles},
  categories, material_triangle_totals:materialTriangleTotals, matrices:matrixStats,root_transform_crosscheck:transformCheck,
  literal_render_materials:literalMaterials,forest_materials:forestMaterials,
  textures:{files:fileStats.size,bytes:[...fileStats.values()].reduce((s,r)=>s+r.bytes,0),
    literal_render_files:literalPaths.size,forest_files:forestPaths.size,forest_surface_files:forestSurfacePaths.size,
    forest_bytes:[...forestPaths].reduce((s,p)=>s+(fileStats.get(p)?.bytes??0),0),
    forest_surface_bytes:[...forestSurfacePaths].reduce((s,p)=>s+(fileStats.get(p)?.bytes??0),0)},
  full_layout_root_count_mismatches:errors,
  source:{path:structure.source,sha256:await digest(structure.source),bytes:(await stat(structure.source)).size},
  limitations:['identity deduplication uses evaluated Mesh pointers, not byte equivalence',
    'shader graph dependencies are conservative linked socket closure, not Cycles ray sampling or baked glTF material equivalence',
    'render shader displacement and secondary fog view layer excluded',
    'layout suppresses procedural tree modifiers; root membership cross-checked against full mesh roots',
    'regular source-library objects remain in literal Render totals; forest material subset is explicitly classified']};
await save('summary.json',summary); await save('assets.json',inventory); await save('textures.json',[...fileStats.values()]);
await save('prototypes.json',inventory.filter(row=>['large_tree','sapling'].includes(row.type)).map(row=>({
  object:row.blender_object,placements:row.instances,triangles:row.evaluated_triangles,vertices:row.evaluated_vertices,
  materials:row.materials,texture_bytes:row.texture_bytes,bounds_metres:row.bounds_metres,
  pre_final_realize_mesh_placements:row.pre_final_realize_mesh_placements,
  pre_final_realize_unique_component_triangles:row.pre_final_realize_unique_component_triangles,
  independently_evaluated_component_sum:row.pre_final_realize_logical_triangles,
  matches_main_scene:typeof row.pre_final_realize_logical_triangles==='number'?row.pre_final_realize_logical_triangles===row.evaluated_triangles:'unknown',
  material_triangles:row.triangles_by_material_per_prototype,
  needle_vs_twig_geometry_split:'unknown_materials_combine_both',
  source_profile:'Render; component diagnostic only bypasses final Realize; source file never saved'})));
const columns=['asset_id','blender_object','source_collection','type','raw_triangles','evaluated_triangles','instances','instanced_triangles','materials','texture_bytes','original_lod','recommended_processing','target_triangles','expected_size','risk'];
const quote=v=>'"'+(Array.isArray(v)?JSON.stringify(v):String(v)).replaceAll('"','""')+'"';
await writeFile(resolve(output,'assets.csv'),[columns.join(','),...inventory.map(r=>columns.map(k=>quote(r[k])).join(','))].join('\n')+'\n');
const resources=[];for(const dir of ['','census-final/'])for(const f of await readdir(resolve(input,dir)))if(f.endsWith('-resources.json'))resources.push({artifact:dir+f,...await read(dir+f)});
await save('resources.json',resources);
const artifacts=[];for(const dir of ['','census-final/'])for(const f of await readdir(resolve(input,dir))) if(/\.(json|jsonl|log)$/.test(f))artifacts.push({file:dir+f,bytes:(await stat(resolve(input,dir,f))).size,sha256:await digest(resolve(input,dir,f))});
await save('provenance.json',{input,artifacts,source:summary.source});
for(const f of ['images.json','solstice-forest-manifest.json','census-final/topology.json','curve-helpers.json'])await save(basename(f),await read(f));
const ratios=[1,0.5,0.25,0.125,0.0625];
const candidates=inventory.filter(r=>r.instances&&typeof r.evaluated_triangles==='number').flatMap(r=>ratios.map(ratio=>({
  asset_id:r.asset_id,ratio,source_triangles:r.evaluated_triangles,
  arithmetic_candidate_triangles:Math.ceil(r.evaluated_triangles*ratio),
  actual_triangles:'unknown',image_difference:'unknown',geometry_error:'unknown',coverage:'unknown',cook_bytes:'unknown',
  status:'experiment_design_only_not_simplified_or_cooked'})));
await save('candidate-matrix.json',candidates);
const texSizes=[4096,2048,1024,512].map(edge=>({edge,
  bc7_or_bc5_full_mips_bytes:Math.round(edge*edge*4/3),
  bc4_full_mips_bytes:Math.round(edge*edge*2/3),
  exact_r8_full_mips_bytes:Math.round(edge*edge*4/3),
  rgba8_canonical_full_mips_bytes:Math.round(edge*edge*16/3),
  vt_inner_128_page_144_area_ratio:144*144/(128*128),
  note:'analytical square image before min-block padding, tail, fallback, pools, compression transport and bank spare layers'}));
await save('texture-cost-formulas.json',texSizes);
console.log(JSON.stringify({textures:summary.textures,categories,root_count:summary.layout.root_count,mismatches:errors,matrices:matrixStats},null,2));
