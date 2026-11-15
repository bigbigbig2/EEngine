"""Export shared Render components, source material slots and explicit attributes.

This is an intermediate geometry library. Admission as Cook-ready happens only
after material conversion and whole-layout Native verification.
"""
import argparse
import gc
import hashlib
import json
import sys
import time
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from geometry_candidates import normalize_uv


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def vector_attribute(mesh, name):
    attribute = mesh.attributes.get(name)
    if attribute is None:
        raise RuntimeError('Missing vector attribute ' + name)
    values = np.empty(len(attribute.data) * 3, dtype=np.float32)
    attribute.data.foreach_get('vector', values)
    values = values.reshape((-1, 3))
    if attribute.domain == 'POINT':
        indices = np.empty(len(mesh.loops), dtype=np.int32)
        mesh.loops.foreach_get('vertex_index', indices)
        values = values[indices]
    if attribute.domain not in ('POINT', 'CORNER'):
        raise RuntimeError('Unsupported vector attribute domain')
    return values


def scalar_attribute(mesh, name):
    attribute = mesh.attributes.get(name)
    if attribute is None:
        raise RuntimeError('Missing scalar/color attribute ' + name)
    if attribute.data_type == 'FLOAT':
        values = np.empty(len(attribute.data), dtype=np.float32)
        attribute.data.foreach_get('value', values)
    elif attribute.data_type in ('FLOAT_COLOR', 'BYTE_COLOR'):
        values = np.empty(len(attribute.data) * 4, dtype=np.float32)
        attribute.data.foreach_get('color', values)
        values = values.reshape((-1, 4))[:, :3] @ np.array([.2126, .7152, .0722], dtype=np.float32)
    else:
        raise RuntimeError('Unsupported scalar attribute type ' + attribute.data_type)
    if attribute.domain == 'POINT':
        indices = np.empty(len(mesh.loops), dtype=np.int32)
        mesh.loops.foreach_get('vertex_index', indices)
        values = values[indices]
    elif attribute.domain != 'CORNER':
        raise RuntimeError('Unsupported scalar domain')
    return values


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--library', required=True)
    parser.add_argument('--only', default='')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    library = json.loads(Path(args.library).read_text(encoding='utf8'))
    result = {'schema': 'pine-forest-geometry-library-v1', 'source_sha256': library['source_sha256'],
              'objects': [], 'status': 'geometry_only_material_conversion_pending'}
    originals = set(bpy.data.scenes)
    for entry in library['objects']:
        if args.only and entry['object'] not in args.only.split(','):
            continue
        started = time.monotonic()
        if digest(entry['snapshot']) != entry['snapshot_sha256']:
            raise RuntimeError('Snapshot changed: ' + entry['object'])
        with bpy.data.libraries.load(entry['snapshot'], link=False) as (_, destination):
            destination.scenes = ['PinePrototypeSnapshot']
        scene, = destination.scenes
        bpy.context.window.scene = scene
        report = json.loads(Path(entry['report']).read_text(encoding='utf8'))
        source_by_name = {c['object']: c for c in report['components']}
        meshes, components, attributes = {}, [], {}
        for obj in scene.objects:
            if obj.type != 'MESH':
                continue
            component = source_by_name.get(obj.name)
            if component is None:
                # Loading multiple snapshots can suffix object names; source
                # object order/identity must never be guessed in that case.
                raise RuntimeError('Snapshot object identity conflict: ' + obj.name)
            components.append({'object': obj.name, 'source_object': component['source_object'],
                'matrix': component['matrix'], 'source_mesh': component['mesh']})
            mesh = obj.data
            if mesh in meshes:
                continue
            if entry['object'] == 'river_water':
                first = scalar_attribute(mesh, 'UV1')
                second = scalar_attribute(mesh, 'UV2')
                uv = mesh.uv_layers.new(name='PineFlow')
                uv.data.foreach_set('uv', np.stack((first, second), axis=1).reshape(-1))
            else:
                normalize_uv(mesh)
            if entry['object'] == 'terrain_main':
                path = scalar_attribute(mesh, 'path')
                river = scalar_attribute(mesh, 'river')
                uv = mesh.uv_layers.new(name='PineTerrainMasks')
                uv.data.foreach_set('uv', np.stack((path, river), axis=1).reshape(-1))
            box_materials = [m for m in mesh.materials if m and any(
                n.type == 'TEX_IMAGE' and n.projection == 'BOX' for n in m.node_tree.nodes)]
            if box_materials:
                # Finite triangle charts for the dominant-axis BOX profile.
                # Exact blend=1/dead_tree is kept as an explicit bake requirement.
                coords = np.array([v.co for v in mesh.vertices], dtype=np.float32)
                uv = mesh.uv_layers.new(name='PineBoxCoordinates')
                values = np.zeros((len(mesh.loops), 2), dtype=np.float32)
                for polygon in mesh.polygons:
                    normal = polygon.normal
                    axis = max(range(3), key=lambda i: abs(normal[i]))
                    for corner in polygon.loop_indices:
                        co = coords[mesh.loops[corner].vertex_index]
                        if axis == 0:
                            values[corner] = (co[1] * (-1 if normal.x < 0 else 1), co[2])
                        elif axis == 1:
                            values[corner] = (co[0] * (-1 if normal.y > 0 else 1), co[2])
                        else:
                            values[corner] = (co[1] * (-1 if normal.z > 0 else 1), co[0])
                uv.data.foreach_set('uv', values.reshape(-1))
            attrs = {'uv_layers': [u.name for u in mesh.uv_layers],
                     'colors': [a.name for a in mesh.color_attributes],
                     'generic': [[a.name, a.domain, a.data_type] for a in mesh.attributes
                                 if not a.name.startswith('.')],
                     'materials': [m.name if m else None for m in mesh.materials]}
            mesh.calc_loop_triangles()
            attrs['triangles'] = len(mesh.loop_triangles)
            meshes[mesh] = attrs
            attributes[mesh.name] = attrs
        # Export genuine material-slot identities with trivial placeholders.
        # Blender PLACEHOLDER mode retains primitive separation but omits IDs.
        placeholders = {}
        material_names = {m: m.name for mesh in meshes for m in mesh.materials if m}
        for material, name in material_names.items():
            material.name = '__PINE_SOURCE_' + name
        for mesh in meshes:
            for index, original in enumerate(list(mesh.materials)):
                if original is None:
                    continue
                name = material_names[original]
                if name not in placeholders:
                    material = bpy.data.materials.new(name)
                    placeholders[name] = material
                mesh.materials[index] = placeholders[name]
        triangles = sum(meshes[obj.data]['triangles'] for obj in scene.objects if obj.type == 'MESH')
        if triangles != entry['triangles']:
            raise RuntimeError('Logical prototype triangle mismatch')
        folder = out / entry['object']
        folder.mkdir(exist_ok=False)
        path = folder / 'geometry.gltf'
        bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLTF_SEPARATE',
            use_active_scene=True, export_apply=False, export_materials='EXPORT',
            export_texcoords=True, export_normals=True, export_tangents=True,
            export_all_vertex_colors=True, export_attributes=False)
        document = json.loads(path.read_text(encoding='utf8'))
        # Source identity includes slots rather than material datablock existence.
        source_names = sorted({m for a in attributes.values() for m in a['materials'] if m})
        exported = {m['name'] for m in document.get('materials', [])}
        if not exported.issubset(set(source_names)):
            raise RuntimeError('Unrecognized exported material identity')
        row = {'object': entry['object'], 'gltf': str(path), 'gltf_sha256': digest(path),
               'source_snapshot': entry['snapshot'], 'source_snapshot_sha256': entry['snapshot_sha256'],
               'logical_triangles': triangles, 'component_count': len(components),
               'unique_mesh_triangles': sum(a['triangles'] for a in meshes.values()),
               'export_mesh_count': len(document['meshes']), 'source_attributes': attributes,
               'source_materials': source_names, 'components': components,
               'seconds': time.monotonic() - started}
        (folder / 'geometry-source.json').write_text(json.dumps(row, indent=2), encoding='utf8')
        result['objects'].append({k: v for k, v in row.items() if k not in ('components', 'source_attributes')})
        (out / 'geometry-library.json').write_text(json.dumps(result, indent=2), encoding='utf8')
        print('FOREST_GEOMETRY_DONE', entry['object'], len(document['meshes']), triangles, flush=True)
        bpy.context.window.scene = next(iter(originals))
        for obj in list(scene.objects):
            bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.scenes.remove(scene)
        for mesh in list(bpy.data.meshes):
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
        for material in list(bpy.data.materials):
            if material.users == 0:
                bpy.data.materials.remove(material)
        for group in list(bpy.data.node_groups):
            if group.users == 0:
                bpy.data.node_groups.remove(group)
        gc.collect()
    print('FOREST_GEOMETRY_LIBRARY_DONE', len(result['objects']), flush=True)


if __name__ == '__main__':
    main()
