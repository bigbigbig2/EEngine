"""Blender Decimate experiment B on one extracted prototype, never a final selection.

Uses Blender's existing modifier, preserves source shader graphs in candidate
snapshots, and emits material-slot placeholder glTF for geometry-only validation.
Ratios are requests; actual counts and errors remain independently reviewable.
"""
import argparse
import json
import sys
import time
from pathlib import Path

import bpy
import numpy as np


def normalize_uv(mesh):
    if mesh.uv_layers:
        return {'source': 'existing_uv_layers', 'layers': [u.name for u in mesh.uv_layers]}
    attribute = mesh.attributes.get('UVMap')
    if attribute is None:
        raise RuntimeError('Missing source UVMap and uv_layers in ' + mesh.name)
    if attribute.data_type != 'FLOAT_VECTOR' or attribute.domain not in ('CORNER', 'POINT'):
        raise RuntimeError('Unsupported source UVMap domain/type in ' + mesh.name)
    data = np.empty(len(attribute.data) * 3, dtype=np.float32)
    attribute.data.foreach_get('vector', data)
    data = data.reshape((-1, 3))
    if attribute.domain == 'POINT':
        indices = np.empty(len(mesh.loops), dtype=np.int32)
        mesh.loops.foreach_get('vertex_index', indices)
        data = data[indices]
    uv_data = np.ascontiguousarray(data[:, :2])
    uv = mesh.uv_layers.new(name='PineUV0', do_init=False)
    uv.data.foreach_set('uv', uv_data.reshape(-1))
    check = np.empty(len(mesh.loops) * 2, dtype=np.float32)
    uv.data.foreach_get('uv', check)
    if not np.array_equal(check, uv_data.reshape(-1)):
        raise RuntimeError('UV normalization mismatch')
    return {'source': 'generic UVMap ' + attribute.domain, 'uv_layer': uv.name,
            'loop_count': len(mesh.loops), 'xy_exact': True}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    parser.add_argument('--ratios', default='1,.5,.25,.125,.0625')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    output = Path(args.out)
    output.mkdir(parents=True, exist_ok=True)
    source_report = json.loads(Path(args.snapshot).with_name('prototype.json').read_text(encoding='utf8'))
    with bpy.data.libraries.load(args.snapshot, link=False) as (data_from, data_to):
        data_to.scenes = ['PinePrototypeSnapshot']
    scene = data_to.scenes[0]
    bpy.context.window.scene = scene
    meshes = [o for o in scene.objects if o.type == 'MESH']
    if not meshes:
        raise RuntimeError('No prototype Mesh objects')
    normalization = {o.name: normalize_uv(o.data) for o in meshes}
    for obj in scene.objects:
        obj.select_set(obj.type == 'MESH')
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    baseline = bpy.context.view_layer.objects.active
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    baseline.data.calc_loop_triangles()
    if len(baseline.data.loop_triangles) != source_report['triangles']:
        raise RuntimeError('Join changed source triangle count')
    results = []
    for ratio in map(float, args.ratios.split(',')):
        if not 0 < ratio <= 1:
            raise RuntimeError('Invalid candidate ratio')
        started = time.monotonic()
        candidate_scene = bpy.data.scenes.new('Candidate')
        candidate_scene.world = scene.world
        candidate = baseline.copy()
        candidate.data = baseline.data.copy()
        candidate_scene.collection.objects.link(candidate)
        bpy.context.window.scene = candidate_scene
        bpy.context.view_layer.objects.active = candidate
        candidate.select_set(True)
        if ratio != 1:
            decimate = candidate.modifiers.new('Blender-QEM-experiment', 'DECIMATE')
            decimate.decimate_type = 'COLLAPSE'
            decimate.ratio = ratio
            decimate.use_collapse_triangulate = True
            bpy.ops.object.modifier_apply(modifier=decimate.name)
        candidate.data.calc_loop_triangles()
        triangles = len(candidate.data.loop_triangles)
        name = 'ratio-' + str(ratio).replace('.', '_')
        destination = output / name
        destination.mkdir(exist_ok=False)
        bpy.data.libraries.write(str(destination / 'candidate.blend'), {candidate_scene},
                                 path_remap='ABSOLUTE', compress=True)
        gltf_path = destination / 'geometry.gltf'
        bpy.ops.export_scene.gltf(filepath=str(gltf_path), export_format='GLTF_SEPARATE',
            use_active_scene=True, export_apply=False, export_materials='PLACEHOLDER',
            export_texcoords=True, export_normals=True, export_tangents=True)
        document = json.loads(gltf_path.read_text(encoding='utf8'))
        primitives = [p for m in document['meshes'] for p in m['primitives']]
        exported_triangles = sum(document['accessors'][p['indices']]['count'] // 3 for p in primitives)
        if exported_triangles != triangles:
            raise RuntimeError('Export changed candidate triangle count')
        if not all('TEXCOORD_0' in p['attributes'] and 'NORMAL' in p['attributes'] for p in primitives):
            raise RuntimeError('Export lost UV/normal')
        if document.get('images') or document.get('textures'):
            raise RuntimeError('Geometry-only diagnostic unexpectedly emitted images')
        row = {'requested_ratio': ratio, 'triangles': triangles,
               'actual_ratio': triangles / source_report['triangles'],
               'vertices': len(candidate.data.vertices), 'source_triangles': source_report['triangles'],
               'gltf': str(gltf_path), 'exported_triangles': exported_triangles,
               'attributes': [p['attributes'] for p in primitives],
               'source_material_slots': [m.name if m else None for m in candidate.data.materials],
               'seconds': time.monotonic() - started,
               'geometry_error': 'unknown', 'coverage_error': 'unknown',
               'status': 'geometry_experiment_only_not_quality_selected'}
        results.append(row)
        (output / 'candidates.json').write_text(json.dumps({'object': source_report['object'],
            'algorithm': 'Blender 5.2.2 Decimate COLLAPSE with triangulation; experimental B, not Solstice thinning',
            'normalization': normalization, 'results': results}, indent=2), encoding='utf8')
        print('CANDIDATE_DONE', source_report['object'], ratio, triangles, flush=True)
        candidate_mesh = candidate.data
        bpy.data.objects.remove(candidate, do_unlink=True)
        bpy.data.meshes.remove(candidate_mesh)
        bpy.data.scenes.remove(candidate_scene)
        bpy.context.window.scene = scene


if __name__ == '__main__':
    main()
