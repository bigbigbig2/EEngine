"""Bounded Render depsgraph audit. No scene save, export, Cook or forest realization.

layout: suppress only procedural tree construction, retain scatter inputs/order.
prototype: evaluate selected objects in isolated scene, retain their dependencies.
Reports geometry before Cycles shader displacement, never calls it final shaded surface.
"""
import argparse
import collections
import json
import sys
import time
import traceback
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

START = time.monotonic()
ARGS = None


def mesh_info(mesh):
    loops = np.empty(len(mesh.polygons), dtype=np.int32)
    slots = np.empty(len(mesh.polygons), dtype=np.int32)
    mesh.polygons.foreach_get('loop_total', loops)
    mesh.polygons.foreach_get('material_index', slots)
    counts = np.maximum(loops - 2, 0)
    by_material = {}
    for slot in np.unique(slots):
        material = mesh.materials[int(slot)] if slot < len(mesh.materials) else None
        by_material[material.name if material else 'unbound'] = int(counts[slots == slot].sum())
    return {'triangles': int(counts.sum()), 'vertices': len(mesh.vertices),
            'polygons': len(mesh.polygons), 'materials': by_material,
            'uv_layers': [u.name for u in mesh.uv_layers],
            'attributes': [a.name for a in mesh.attributes]}


class AuditEngine(bpy.types.RenderEngine):
    bl_idname = 'PINE_AUDIT_RENDER'
    bl_label = 'Pine Read Only Depsgraph Audit'
    bl_use_preview = False

    def render(self, depsgraph):
        try:
            report = {'mode': depsgraph.mode, 'audit': ARGS.mode, 'object': ARGS.object,
                      'view_layer': depsgraph.view_layer_eval.name,
                      'geometry_scope': 'evaluated dependency graph, excluding Cycles shader displacement',
                      'meshes': {}, 'counts_by_object': {}, 'bounds': None,
                      'procedural_suppressed': SUPPRESSED, 'errors': [], 'instances': 0,
                      'logical_triangles': 0, 'regular_entries': 0, 'all_entries': 0}
            counts = collections.Counter()
            seen = {}
            low = np.full(3, np.inf)
            high = np.full(3, -np.inf)
            with (Path(ARGS.out) / (ARGS.name + '-placements.jsonl')).open('w', encoding='utf8') as f:
                for i, inst in enumerate(depsgraph.object_instances):
                    obj = inst.object
                    if obj is None:
                        continue
                    original = obj.original
                    name = original.name
                    report['all_entries'] += 1
                    if inst.is_instance:
                        report['instances'] += 1
                    else:
                        report['regular_entries'] += 1
                    counts[name] += 1
                    mesh = obj.data if obj.type == 'MESH' else None
                    mesh_key = None
                    if mesh is not None:
                        pointer = mesh.as_pointer()
                        if pointer not in seen:
                            mesh_key = name + ':' + str(len(seen))
                            seen[pointer] = mesh_key
                            corners = np.array([list(c) for c in obj.bound_box])
                            report['meshes'][mesh_key] = {'object': name, **mesh_info(mesh),
                                'local_bounds': [corners.min(axis=0).tolist(), corners.max(axis=0).tolist()]}
                        mesh_key = seen[pointer]
                        report['logical_triangles'] += report['meshes'][mesh_key]['triangles']
                        if len(mesh.vertices):
                            corners = np.array([list(inst.matrix_world @ Vector(c)) for c in obj.bound_box])
                            low = np.minimum(low, corners.min(axis=0))
                            high = np.maximum(high, corners.max(axis=0))
                    row = {'object': name, 'type': obj.type, 'mesh': mesh_key,
                           'instance': inst.is_instance, 'show_self': inst.show_self,
                           'parent': inst.parent.original.name if inst.parent else None,
                           'persistent_id': list(inst.persistent_id),
                           'matrix': [list(row) for row in inst.matrix_world]}
                    f.write(json.dumps(row, ensure_ascii=False) + '\n')
            report['counts_by_object'] = dict(counts)
            report['unique_mesh_triangles'] = sum(m['triangles'] for m in report['meshes'].values())
            if np.isfinite(low).all():
                report['bounds'] = {'min': low.tolist(), 'max': high.tolist(), 'size': (high-low).tolist()}
            report['seconds_in_script'] = time.monotonic() - START
            (Path(ARGS.out) / (ARGS.name + '.json')).write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf8')
            print('AUDIT_DONE', ARGS.name, report['mode'], report['all_entries'], report['logical_triangles'], flush=True)
            res = self.begin_result(0, 0, 1, 1)
            self.end_result(res)
        except Exception:
            (Path(ARGS.out) / (ARGS.name + '-failure.txt')).write_text(traceback.format_exc(), encoding='utf8')
            raise


SUPPRESSED = []


def main():
    global ARGS
    ap = argparse.ArgumentParser()
    ap.add_argument('--mode', choices=['layout', 'prototype'], required=True)
    ap.add_argument('--object', default='terrain_main')
    ap.add_argument('--out', required=True)
    ap.add_argument('--name', required=True)
    ARGS = ap.parse_args(sys.argv[sys.argv.index('--')+1:])
    Path(ARGS.out).mkdir(parents=True, exist_ok=True)
    # Capture all actual 5.2 modifier input values before any in-memory edits.
    inputs = {}
    for obj in bpy.data.objects:
        for mod in obj.modifiers:
            if mod.type != 'NODES' or not mod.node_group:
                continue
            values = {}
            for item in mod.node_group.interface.items_tree:
                if item.item_type != 'SOCKET' or item.in_out != 'INPUT':
                    continue
                prop = getattr(mod.properties.inputs, item.identifier, None)
                if prop is not None and hasattr(prop, 'value'):
                    v = prop.value
                    if isinstance(v, bpy.types.ID):
                        v = {'name': v.name, 'type': type(v).__name__}
                    elif not isinstance(v, (str, float, int, bool)) and v is not None:
                        v = list(v)
                    values[item.identifier] = {'name': item.name, 'value': v,
                                               'type': str(getattr(prop, 'type', '')),
                                               'attribute': str(getattr(prop, 'attribute_name', ''))}
            inputs[obj.name + '/' + mod.name] = values
    (Path(ARGS.out) / (ARGS.name + '-modifier-inputs.json')).write_text(json.dumps(inputs, indent=2), encoding='utf8')
    if ARGS.mode == 'layout':
        scene = bpy.data.scenes['main_scene']
        for obj in bpy.data.scenes['trees'].objects:
            for mod in obj.modifiers:
                if mod.type == 'NODES':
                    mod.show_render = False
                    mod.show_viewport = False
                    SUPPRESSED.append(obj.name + '/' + mod.name)
    else:
        scene = bpy.data.scenes.new('PineIsolatedAudit')
        obj = bpy.data.objects[ARGS.object]
        scene.collection.objects.link(obj)
        camera_data = bpy.data.cameras.new('AuditCamera')
        camera = bpy.data.objects.new('AuditCamera', camera_data)
        scene.collection.objects.link(camera)
        scene.camera = camera
    scene.use_nodes = False
    for layer in scene.view_layers:
        layer.use = layer == scene.view_layers[0]
    scene.render.resolution_x = scene.render.resolution_y = 1
    scene.render.resolution_percentage = 100
    bpy.utils.register_class(AuditEngine)
    scene.render.engine = AuditEngine.bl_idname
    print('AUDIT_BEGIN', ARGS.name, SUPPRESSED, flush=True)
    bpy.ops.render.render(scene=scene.name)
    if not (Path(ARGS.out) / (ARGS.name + '.json')).is_file():
        raise RuntimeError('Render callback did not produce audit result')


if __name__ == '__main__':
    main()
