"""Read-only Pine Forest structure/depsgraph diagnostics; never saves the blend."""
import argparse
import collections
import json
import os
import sys
import time
from pathlib import Path

import bpy


def value(v):
    if isinstance(v, bpy.types.ID):
        return {'id_type': type(v).__name__, 'name': v.name_full}
    if isinstance(v, (str, int, float, bool)) or v is None:
        return v
    try:
        return list(v)
    except Exception:
        return str(v)


def socket(s):
    r = {'name': s.name, 'identifier': s.identifier, 'linked': s.is_linked}
    if hasattr(s, 'default_value'):
        r['default'] = value(s.default_value)
    return r


def tree(t):
    nodes = []
    for n in t.nodes:
        r = {'name': n.name, 'type': n.bl_idname, 'mute': n.mute,
             'inputs': [socket(s) for s in n.inputs]}
        for k in ('node_tree', 'image', 'operation', 'data_type', 'mode',
                  'domain', 'transform_space', 'attribute_name', 'is_active_output'):
            if hasattr(n, k):
                r[k] = value(getattr(n, k))
        if n.bl_idname == 'ShaderNodeTexImage':
            r.update(interpolation=n.interpolation, extension=n.extension, projection=n.projection)
        nodes.append(r)
    interface = []
    for i in t.interface.items_tree:
        if i.item_type == 'SOCKET':
            interface.append({'name': i.name, 'id': i.identifier, 'in_out': i.in_out,
                              'type': i.socket_type, 'default': value(getattr(i, 'default_value', None))})
    return {'name': t.name, 'type': t.bl_idname, 'interface': interface, 'nodes': nodes,
            'links': [[l.from_node.name, l.from_socket.identifier, l.to_node.name, l.to_socket.identifier]
                      for l in t.links]}


def raw_mesh(m):
    counts = collections.Counter()
    for p in m.polygons:
        counts[p.material_index] += max(0, p.loop_total - 2)
    return {'vertices': len(m.vertices), 'triangles': sum(counts.values()),
            'triangles_by_material_slot': dict(counts), 'materials': [x.name if x else None for x in m.materials],
            'uv_layers': [x.name for x in m.uv_layers]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    a = ap.parse_args(sys.argv[sys.argv.index('--') + 1:])
    start = time.monotonic()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    objects = []
    for o in bpy.data.objects:
        modifiers = []
        for m in o.modifiers:
            r = {'name': m.name, 'type': m.type, 'viewport': m.show_viewport, 'render': m.show_render}
            if m.type == 'NODES':
                r.update(group=m.node_group.name if m.node_group else None)
                try:
                    r['properties'] = {k: value(v) for k, v in m.items()}
                except TypeError as error:
                    r['properties'] = {}
                    r['properties_error'] = str(error)
                if hasattr(m, 'properties') and m.node_group:
                    r['properties_api'] = 'modifier.properties.inputs'
                    r['properties'] = {}
                    for item in m.node_group.interface.items_tree:
                        if item.item_type == 'SOCKET' and item.in_out == 'INPUT':
                            prop = getattr(m.properties.inputs, item.identifier, None)
                            if prop is not None:
                                r['properties'][item.identifier] = {
                                    'name': item.name, 'value': value(getattr(prop, 'value', None)),
                                    'type': str(getattr(prop, 'type', '')), 'attribute': str(getattr(prop, 'attribute_name', ''))}
            for k in ('levels', 'render_levels', 'subdivision_type', 'strength', 'mid_level', 'texture_coords'):
                if hasattr(m, k):
                    r[k] = value(getattr(m, k))
            modifiers.append(r)
        objects.append({'name': o.name, 'type': o.type, 'data': o.data.name if o.data else None,
                        'collections': [c.name for c in o.users_collection],
                        'hide_render': o.hide_render, 'hide_viewport': o.hide_viewport,
                        'instance_type': o.instance_type,
                        'instance_collection': o.instance_collection.name if o.instance_collection else None,
                        'matrix': [list(row) for row in o.matrix_world],
                        'materials': [s.material.name if s.material else None for s in o.material_slots],
                        'modifiers': modifiers})
    def layer(l):
        return {'collection': l.collection.name, 'exclude': l.exclude, 'hide_viewport': l.hide_viewport,
                'children': [layer(c) for c in l.children]}
    scenes = []
    for s in bpy.data.scenes:
        scenes.append({'name': s.name, 'objects': [o.name for o in s.objects],
                       'root_collection': s.collection.name, 'world': s.world.name if s.world else None,
                       'camera': s.camera.name if s.camera else None, 'engine': s.render.engine,
                       'unit_scale': s.unit_settings.scale_length,
                       'simplify': s.render.use_simplify,
                       'view_layers': [{'name': l.name, 'tree': layer(l.layer_collection)} for l in s.view_layers]})
    images = []
    for i in bpy.data.images:
        p = bpy.path.abspath(i.filepath, library=i.library)
        images.append({'name': i.name, 'path': p, 'source': i.source,
                       'colorspace': i.colorspace_settings.name, 'alpha_mode': i.alpha_mode,
                       'packed': bool(i.packed_file) or bool(i.packed_files),
                       'bytes': os.path.getsize(p) if os.path.isfile(p) else None})
    result = {'schema': 'pine-forest-structure-v1', 'source': bpy.data.filepath,
              'blender': bpy.app.version_string, 'scenes': scenes, 'objects': objects,
              'collections': [{'name': c.name, 'hide_render': c.hide_render, 'hide_viewport': c.hide_viewport,
                               'objects': [o.name for o in c.objects], 'children': [x.name for x in c.children]}
                              for c in bpy.data.collections],
              'meshes': {m.name: raw_mesh(m) for m in bpy.data.meshes},
              'groups': [tree(t) for t in bpy.data.node_groups],
              'materials': [{'name': m.name, 'surface_render_method': m.surface_render_method,
                             'backface': m.use_backface_culling, 'graph': tree(m.node_tree) if m.node_tree else None}
                            for m in bpy.data.materials],
              'worlds': [{'name': w.name, 'graph': tree(w.node_tree) if w.node_tree else None} for w in bpy.data.worlds],
              'images': images, 'seconds': time.monotonic()-start}
    (out / 'structure.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print('STRUCTURE_DONE', len(objects), 'objects', len(result['groups']), 'groups', result['seconds'], flush=True)


if __name__ == '__main__':
    main()
