"""Read small Render snapshots; never evaluate or modify the source forest."""
import argparse
import hashlib
import json
import sys
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from geometry_candidates import normalize_uv


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    parser.add_argument('--export-geometry', action='store_true')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    with bpy.data.libraries.load(args.snapshot, link=False) as (source, destination):
        destination.scenes = ['PinePrototypeSnapshot']
    scene, = destination.scenes
    bpy.context.window.scene = scene
    objects = []
    for obj in scene.objects:
        if obj.type != 'MESH':
            continue
        normalization = normalize_uv(obj.data)
        obj.data.calc_loop_triangles()
        uv = np.empty(len(obj.data.loops) * 2, dtype=np.float32)
        obj.data.uv_layers[0].data.foreach_get('uv', uv)
        uv = uv.reshape((-1, 2))
        objects.append({'name': obj.name, 'triangles': len(obj.data.loop_triangles),
            'matrix': [list(row) for row in obj.matrix_world], 'bounds': [list(c) for c in obj.bound_box],
            'normalization': normalization, 'uv_min': uv.min(axis=0).tolist(), 'uv_max': uv.max(axis=0).tolist(),
            'materials': [{'name': m.name if m else None, 'triangles': sum(t.material_index == i for t in obj.data.loop_triangles)}
                          for i, m in enumerate(obj.data.materials)]})
    materials = []
    for name in ('pine_bark', 'pine_twig'):
        material = bpy.data.materials.get(name)
        if not material:
            continue
        tree = material.node_tree
        nodes = []
        for node in tree.nodes:
            inputs = []
            for socket in node.inputs:
                value = getattr(socket, 'default_value', None)
                if value is not None and not isinstance(value, (float, int, str)):
                    value = list(value)
                inputs.append({'id': socket.identifier, 'value': value,
                               'links': [[l.from_node.name, l.from_socket.identifier] for l in socket.links]})
            entry = {'name': node.name, 'type': node.bl_idname, 'inputs': inputs}
            for key in ('space', 'base', 'operation', 'blend_type', 'data_type', 'clamp_factor', 'clamp_result'):
                if hasattr(node, key):
                    entry[key] = getattr(node, key)
            if node.type == 'TEX_IMAGE' and node.image:
                path = Path(bpy.path.abspath(node.image.filepath)).resolve(strict=True)
                entry['image'] = {'path': str(path), 'size': list(node.image.size),
                    'colorspace': node.image.colorspace_settings.name,
                    'sha256': hashlib.file_digest(path.open('rb'), 'sha256').hexdigest()}
            nodes.append(entry)
        materials.append({'name': name, 'displacement_method': material.displacement_method, 'nodes': nodes})
    Path(args.out, 'inspection.json').write_text(json.dumps({'objects': objects, 'materials': materials}, indent=2), encoding='utf8')
    if args.export_geometry:
        require_single = [o for o in scene.objects if o.type == 'MESH']
        if len(require_single) != 1 or len(objects) != 1 or objects[0]['triangles'] != 4312:
            raise RuntimeError('Geometry export is restricted to the audited 4312-triangle twig')
        bpy.ops.export_scene.gltf(filepath=str(Path(args.out, 'geometry.gltf')),
            export_format='GLTF_SEPARATE', use_active_scene=True, export_apply=False,
            export_materials='NONE', export_texcoords=True, export_normals=True, export_tangents=True)


if __name__ == '__main__':
    main()
