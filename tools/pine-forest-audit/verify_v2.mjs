/** Independent arithmetic/identity and document-reference checks, no Cook. */
import assert from 'node:assert/strict';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve, dirname, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
const directory=resolve(process.argv[2]??'tools/pine-forest-audit/results-2026-11-14');
const read=async name=>JSON.parse((await readFile(resolve(directory,name),'utf8')).replace(/^\uFEFF/,''));
const summary=await read('summary.json'),assets=await read('assets.json'),prototypes=await read('prototypes.json');
const textures=await read('textures.json'),images=await read('images.json'),solstice=await read('solstice-forest-manifest.json');
const curves=await read('curve-helpers.json');
const semantics=await read('render-semantics.json'),exporter=await read('exporter-fixture.json'),importer=await read('importer-fixture.json');
const digest=async path=>{const h=createHash('sha256');for await(const chunk of createReadStream(path))h.update(chunk);return h.digest('hex');};
assert.equal(curves.length,2);
for(const c of curves){assert.equal(c.modifiers,0);assert.equal(c.triangles,0);assert.equal(c.bevel_depth,0);assert.equal(c.extrude,0);}
const sum=values=>values.reduce((a,b)=>a+b,0);
assert.equal(assets.length,299);
assert.equal(sum(assets.map(r=>r.instances)),881649);
assert.equal(sum(assets.filter(r=>typeof r.instanced_triangles==='number').map(r=>r.instanced_triangles)),4895981046);
assert.equal(sum(Object.values(summary.material_triangle_totals)),4895981046);
assert.deepEqual(summary.root_transform_crosscheck,{layout_roots:881649,matched:881649,duplicate_layout_keys:0,missing:0,different:0,remaining:0});
assert.equal(summary.full_layout_root_count_mismatches.length,0);
assert.equal(prototypes.length,23);
for(const p of prototypes){
  assert.equal(p.matches_main_scene,true,p.object);
  assert.equal(sum(Object.values(p.material_triangles)),p.triangles,p.object);
  assert(Number.isInteger(p.vertices)&&p.vertices>0,p.object);
  assert(p.pre_final_realize_unique_component_triangles<=p.triangles,p.object);
}
assert.equal(sum(prototypes.map(r=>r.triangles)),60981806);
assert.equal(sum(prototypes.map(r=>r.placements)),2923);
assert.equal(textures.length,98);
assert.equal(sum(textures.map(r=>r.bytes)),2578063187);
assert.equal(images.length,98);
assert.equal(images.filter(r=>r.error).length,0);
assert.equal(textures.filter(r=>r.forest_surface_dependency).length,92);
assert.equal(textures.filter(r=>r.forest_shader_dependency&&!r.forest_surface_dependency).length,5);
assert.equal(solstice.instances,2276);
assert.equal(solstice.uniqueTriangles,3041306);
assert.equal(solstice.logicalTriangles,287763636);
assert.equal(semantics.forest_material_count,31);
assert.deepEqual([...semantics.materials.map(m=>m.name)].sort(),[...summary.forest_materials].sort());
assert.equal(semantics.literal_ordinary_mesh_count,140);
assert.equal(semantics.members.length,140);
assert.equal(sum(semantics.members.map(m=>m.count)),140);
assert.equal(semantics.members.filter(m=>m.object_material_override).length,0);
assert.equal(semantics.duplicate_file_alias_groups.length,16);
assert.equal(semantics.render_settings.main_scene.cycles.texture_limit_render,'2048');
assert.equal(semantics.render_settings.main_scene.view.view_transform,'Filmic');
assert.equal(semantics.materials.find(m=>m.name==='main_terrain').displacement_method,'DISPLACEMENT');
for(const name of ['fir_bark','pine_bark'])assert.equal(semantics.materials.find(m=>m.name===name).displacement_method,'BUMP');
for(const asset of assets)if(typeof asset.internal_mesh_placements_per_prototype==='number')
  assert(Number.isInteger(asset.internal_mesh_placements_per_prototype),asset.blender_object);
assert.equal(await digest(semantics.raw_diagnostic),semantics.source_sha256);
assert.equal(await digest(summary.source.path),summary.source.sha256);
assert.equal(exporter.status,'passed');
assert.equal(exporter.uv_layers.length,0);
assert(exporter.generic_uv_export.attributes.every(a=>'TEXCOORD_0' in a));
assert.equal(exporter.render_triangles,12);
assert.equal(exporter.apply_modifiers_export_triangles,2);
assert.equal(importer.status,'passed');
assert.equal(importer.cases.find(c=>c.name==='small').exit_code,0);
assert.equal(importer.cases.find(c=>c.name==='capacity').count,524289);
assert.match(importer.cases.find(c=>c.name==='capacity').stderr,/Catalog placement capacity exceeded/);
const files=['docs/design/pine-forest-eengine-asset-pipeline-2026-11.md','docs/implementation/pine-forest-eengine-execution-2026-11.md'];
let links=0,references=0;
for(const file of files){
  const text=(await readFile(file,'utf8')).replace(/^\uFEFF/,'');
  assert(text.startsWith('---\n')||text.startsWith('---\r\n'),file);
  assert(/^state: current$/m.test(text));
  assert(!text.includes('{{TREE_TABLE}}'));
  const front=text.split(/\r?\n---\r?\n/)[0];
  for(const match of front.matchAll(/^    - (.+)$/gm)){
    await stat(resolve(match[1].trim()));references++;
  }
  for(const match of text.matchAll(/\]\(([^)]+)\)/g)){
    const target=match[1].replace(/^<|>$/g,'').split('#')[0];
    if(!target||/^(https?:|mailto:)/.test(target))continue;
    await stat(isAbsolute(target)?target:resolve(dirname(file),decodeURIComponent(target)));links++;
  }
}
const diagnosticSources={};
for(const name of ['audit_v2.py','inspect_render_semantics.py','summarize_v2.mjs','summarize_semantics.mjs','check_exporter_fixture.py','inspect_importer_fixture.mjs','verify_v2.mjs'])
  diagnosticSources[name]=await digest(resolve('tools/pine-forest-audit',name));
const report={status:'passed',checks:{assets:assets.length,prototypes:prototypes.length,
  prototype_component_sums_matching_main:prototypes.filter(p=>p.matches_main_scene).length,
  root_identity_and_f32_matrices:881649,external_files:textures.length,doc_local_links:links,frontmatter_references:references,
  material_parameter_records:31,ordinary_members:140,alias_groups:16,
  synthetic_exporter:'Attribute UV present; Apply uses VIEWPORT',synthetic_catalog:'Historical pre-fix fixture: TRS accepted; custom/capacity rejected; current pagination evidence belongs to pipeline offline-integration.json',source_blend_unchanged:true},
  diagnostic_source_sha256:diagnosticSources,
  source_revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim(),
  not_run:['complete quality-selected forest conversion','whole forest Cook/export','forest WebGPU rendering','RTX2060SUPER performance'],
  note:'Independent audit arithmetic and documentation references; retains historical pre-fix Catalog evidence. Current prototype/reference/Offline execution is recorded separately in pipeline results; not GPU/visual qualification'};
await writeFile(resolve(directory,'verification.json'),JSON.stringify(report,null,2)+'\n');
console.log(report);
