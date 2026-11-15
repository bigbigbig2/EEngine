"""Attribute-aware source candidates using the engine's pinned meshoptimizer.

Indices select original corner attributes; normals/UVs are never invented by this
boundary. The returned donor metric is reported, not substituted for Hausdorff or
EEngine Query error. Unsupported prototype/live-attribute domains are rejected.
"""
import argparse
import ctypes
import hashlib
import json
import math
import sys
import time
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from geometry_candidates import normalize_uv


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    parser.add_argument('--receipt', required=True)
    parser.add_argument('--error', type=float, default=.005)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    output = Path(args.out)
    output.mkdir(parents=True, exist_ok=True)
    receipt = json.loads(Path(args.receipt).read_text(encoding='utf8'))
    for path, expected in {**receipt['inputs'], receipt['binary']: receipt['binary_sha256']}.items():
        with Path(path).open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
                raise RuntimeError('Native simplifier input identity changed: ' + path)
    library = ctypes.CDLL(receipt['binary'])
    simplify = library.pine_simplify
    pointer = ctypes.c_void_p
    simplify.argtypes = [pointer, pointer, ctypes.c_size_t, pointer, ctypes.c_size_t,
                        pointer, ctypes.c_size_t, pointer, ctypes.c_size_t,
                        ctypes.c_float, ctypes.POINTER(ctypes.c_float)]
    simplify.restype = ctypes.c_size_t
    report = json.loads(Path(args.snapshot).with_name('prototype.json').read_text(encoding='utf8'))
    if report['object'] not in ('pine_twig_02', 'fir_twig_main_a', 'grass_medium_01_large_b_lod1',
                                'rock_moss_set_01_a_lod0'):
        raise RuntimeError('Pilot source schema not validated for this object')
    with bpy.data.libraries.load(args.snapshot, link=False) as (data_from, data_to):
        data_to.scenes = ['PinePrototypeSnapshot']
    source_scene = data_to.scenes[0]
    objects = [o for o in source_scene.objects if o.type == 'MESH']
    if len(objects) != 1:
        raise RuntimeError('Expected one pilot mesh')
    mesh = objects[0].data
    normalize_uv(mesh)
    if mesh.color_attributes or len(mesh.uv_layers) > 1:
        raise RuntimeError('Unsupported pilot live color/UV channels')
    mesh.calc_loop_triangles()
    source_positions = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
    mesh.vertices.foreach_get('co', source_positions)
    source_positions = source_positions.reshape((-1, 3))
    loop_vertices = np.empty(len(mesh.loops), dtype=np.int32)
    mesh.loops.foreach_get('vertex_index', loop_vertices)
    normals = np.empty(len(mesh.corner_normals) * 3, dtype=np.float32)
    mesh.corner_normals.foreach_get('vector', normals)
    uv = np.empty(len(mesh.loops) * 2, dtype=np.float32)
    mesh.uv_layers.active.data.foreach_get('uv', uv)
    values = np.concatenate((source_positions[loop_vertices], normals.reshape((-1, 3)), uv.reshape((-1, 2))), axis=1)
    generic = mesh.attributes.get('UVMap')
    generic_values = None
    if generic is not None and generic.data_type == 'FLOAT_VECTOR':
        if generic.domain != 'CORNER':
            raise RuntimeError('Unsupported generic UV domain')
        generic_values = np.empty(len(generic.data) * 3, dtype=np.float32)
        generic.data.foreach_get('vector', generic_values)
        generic_values = generic_values.reshape((-1, 3))
        if not np.array_equal(generic_values[:, :2], uv.reshape((-1, 2))):
            raise RuntimeError('Source generic and standard UV disagree')
        values = np.concatenate((values, generic_values[:, 2:3]), axis=1)
    if not np.isfinite(values).all():
        raise RuntimeError('Nonfinite pilot corner attributes')
    unique, inverse = np.unique(values, axis=0, return_inverse=True)
    positions = np.ascontiguousarray(unique[:, :3])
    attributes = np.ascontiguousarray(unique[:, 3:8])
    weights = np.asarray([.5, .5, .5, 1, 1], dtype=np.float32)
    domains = {}
    for triangle in mesh.loop_triangles:
        domains.setdefault(triangle.material_index, []).extend(int(inverse[loop]) for loop in triangle.loops)
    domains = {key: np.asarray(indices, dtype=np.uint32) for key, indices in domains.items()}
    results = []
    for ratio in (1.0, .5, .25, .125, .0625):
        started = time.monotonic()
        triangles, material_ids, errors = [], [], []
        for material, indices in domains.items():
            error = ctypes.c_float(0)
            destination = np.empty_like(indices)
            if ratio == 1:
                destination[:] = indices
                count = len(indices)
            else:
                count = simplify(destination.ctypes.data, indices.ctypes.data, len(indices),
                    positions.ctypes.data, len(positions), attributes.ctypes.data, 5,
                    weights.ctypes.data, math.ceil(len(indices) / 3 * ratio) * 3,
                    args.error, ctypes.byref(error))
            if not count or count > len(indices) or count % 3:
                raise RuntimeError('Invalid native simplifier index extent')
            triangles.extend(destination[:count].reshape((-1, 3)).tolist())
            material_ids.extend([material] * (count // 3))
            errors.append(error.value)
        candidate_mesh = bpy.data.meshes.new('MeshoptCandidate')
        flat = [index for triangle in triangles for index in triangle]
        candidate_mesh.from_pydata([positions[index] for index in flat], [],
            [(i, i + 1, i + 2) for i in range(0, len(flat), 3)])
        for material in mesh.materials:
            candidate_mesh.materials.append(material)
        for polygon, material in zip(candidate_mesh.polygons, material_ids):
            polygon.material_index = material
            polygon.use_smooth = True
        candidate_uv = candidate_mesh.uv_layers.new(name=mesh.uv_layers.active.name)
        candidate_uv.data.foreach_set('uv', np.ascontiguousarray(unique[flat, 6:8]).reshape(-1))
        if generic_values is not None:
            candidate_generic = candidate_mesh.attributes.new('UVMap', 'FLOAT_VECTOR', 'CORNER')
            candidate_generic.data.foreach_set('vector', np.ascontiguousarray(unique[flat, 6:9]).reshape(-1))
        candidate_mesh.normals_split_custom_set(unique[flat, 3:6])
        scene = bpy.data.scenes.new('Candidate')
        scene.world = source_scene.world
        obj = bpy.data.objects.new('MeshoptCandidate', candidate_mesh)
        scene.collection.objects.link(obj)
        bpy.context.window.scene = scene
        case = output / ('ratio-' + str(ratio).replace('.', '_'))
        case.mkdir(exist_ok=False)
        bpy.data.libraries.write(str(case / 'candidate.blend'), {scene}, path_remap='ABSOLUTE', compress=True)
        path = case / 'geometry.gltf'
        bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLTF_SEPARATE',
            use_active_scene=True, export_apply=False, export_materials='PLACEHOLDER',
            export_texcoords=True, export_normals=True, export_tangents=True)
        document = json.loads(path.read_text(encoding='utf8'))
        exported_count = sum(document['accessors'][p['indices']]['count'] // 3
                             for m in document['meshes'] for p in m['primitives'])
        if exported_count != len(triangles):
            raise RuntimeError('Native candidate export changed source triangle count')
        results.append({'requested_ratio': ratio, 'triangles': len(triangles),
            'actual_ratio': len(triangles) / report['triangles'], 'source_triangles': report['triangles'],
            'gltf': str(path), 'donor_relative_error': max(errors), 'requested_error': args.error,
            'geometry_error': 'unknown_independent_Hausdorff_not_measured',
            'attribute_weights_normal_uv': weights.tolist(),
            'seconds': time.monotonic() - started, 'status': 'experiment_not_quality_selected'})
        (output / 'candidates.json').write_text(json.dumps({'object': report['object'],
            'algorithm': receipt['profile'], 'donor_revision': receipt['donor_revision'],
            'native_binary_sha256': receipt['binary_sha256'], 'results': results}, indent=2), encoding='utf8')
        bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.meshes.remove(candidate_mesh)
        bpy.data.scenes.remove(scene)
        print('MESHOPT_CANDIDATE_DONE', ratio, len(triangles), max(errors), flush=True)


if __name__ == '__main__':
    main()
