"""Read-only independent audit. Never save, export, realize, or cook geometry.

Runs with Blender --disable-autoexec. Full mode preserves source modifiers;
layout mode is explicitly a suppressed diagnostic, never a final count.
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
SUPPRESSED = []


def dump(name, value):
    (Path(ARGS.out) / name).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf8')


def mesh_stats(mesh):
    loops = np.empty(len(mesh.polygons), dtype=np.int32)
    slots = np.empty(len(mesh.polygons), dtype=np.int32)
    mesh.polygons.foreach_get('loop_total', loops)
    mesh.polygons.foreach_get('material_index', slots)
    triangles = np.maximum(loops.astype(np.int64) - 2, 0)
    materials = {}
    for slot in np.unique(slots):
        mat = mesh.materials[int(slot)] if slot < len(mesh.materials) else None
        materials[mat.name if mat else 'unbound'] = int(triangles[slots == slot].sum())
    return dict(triangles=int(triangles.sum()), vertices=len(mesh.vertices),
                polygons=len(mesh.polygons), materials=materials,
                uv_layers=[u.name for u in mesh.uv_layers],
                attributes=[dict(name=a.name, type=a.data_type, domain=a.domain) for a in mesh.attributes])


def collect(dg):
    report = dict(schema='pine-independent-v2', blender=bpy.app.version_string,
                  source=bpy.data.filepath, mode=dg.mode, task=ARGS.mode,
                  object=ARGS.object, suppressed=SUPPRESSED, meshes={}, objects={},
                  entries=0, visible_entries=0, mesh_placements=0, instances=0,
                  logical_triangles=0, excluded=collections.Counter(), errors=[],
                  root_placements={}, non_mesh_objects={},
                  scope='render depsgraph before Cycles shader displacement; show_self mesh entries only')
    low = np.full(3, np.inf)
    high = np.full(3, -np.inf)
    seen = {}
    with (Path(ARGS.out) / (ARGS.name + '-placements.jsonl')).open('w', encoding='utf8') as stream:
        for inst in dg.object_instances:
            report['entries'] += 1
            obj = inst.object
            if obj is None:
                report['excluded']['null'] += 1
                continue
            if not inst.show_self:
                report['excluded']['show_self_false'] += 1
                continue
            report['visible_entries'] += 1
            pid = [v for v in inst.persistent_id if v != 2147483647]
            # GN identities are inner-to-outer. The authored root has one
            # term. Converted curve mesh components add another term.
            if inst.parent and inst.parent.original.name == 'terrain_main' and len(pid) == 1:
                root_name = obj.original.name
                report['root_placements'][root_name] = report['root_placements'].get(root_name, 0) + 1
            if obj.type != 'MESH':
                report['excluded'][obj.type] += 1
                name = obj.original.name
                report['non_mesh_objects'][name] = report['non_mesh_objects'].get(name, 0) + 1
                stream.write(json.dumps(dict(object=name, mesh=None, type=obj.type,
                    instance=inst.is_instance,
                    parent=inst.parent.original.name if inst.parent else None,
                    persistent_id=list(inst.persistent_id),
                    matrix=[list(r) for r in inst.matrix_world]), separators=(',', ':')) + '\n')
                continue
            mesh = obj.data
            if not len(mesh.polygons):
                report['excluded']['empty_mesh'] += 1
                continue
            name = obj.original.name
            pointer = mesh.as_pointer()
            if pointer not in seen:
                key = str(len(seen))
                seen[pointer] = key
                report['meshes'][key] = dict(object=name, data_name=mesh.name, **mesh_stats(mesh),
                    local_bounds=[list(c) for c in obj.bound_box])
            key = seen[pointer]
            stat = report['meshes'][key]
            row = report['objects'].setdefault(name, dict(placements=0, instances=0, logical_triangles=0, meshes=[]))
            row['placements'] += 1
            row['instances'] += int(inst.is_instance)
            row['logical_triangles'] += stat['triangles']
            if key not in row['meshes']:
                row['meshes'].append(key)
            report['mesh_placements'] += 1
            report['instances'] += int(inst.is_instance)
            report['logical_triangles'] += stat['triangles']
            corners = np.array([list(inst.matrix_world @ Vector(c)) for c in obj.bound_box])
            low = np.minimum(low, corners.min(axis=0))
            high = np.maximum(high, corners.max(axis=0))
            stream.write(json.dumps(dict(object=name, mesh=key, instance=inst.is_instance,
                parent=inst.parent.original.name if inst.parent else None,
                persistent_id=list(inst.persistent_id),
                matrix=[list(r) for r in inst.matrix_world]), separators=(',', ':')) + '\n')
    report['unique_triangles'] = sum(m['triangles'] for m in report['meshes'].values())
    report['unique_vertices'] = sum(m['vertices'] for m in report['meshes'].values())
    report['bounds'] = dict(min=low.tolist(), max=high.tolist(), size=(high-low).tolist()) if np.isfinite(low).all() else None
    report['script_seconds'] = time.monotonic() - START
    dump(ARGS.name + '.json', report)
    print('AUDIT_DONE', ARGS.name, report['mesh_placements'], report['logical_triangles'], flush=True)


class AuditEngine(bpy.types.RenderEngine):
    bl_idname = 'PINE_INDEPENDENT_AUDIT'
    bl_label = 'Independent read only audit'
    def render(self, depsgraph):
        try:
            collect(depsgraph)
            self.end_result(self.begin_result(0, 0, 1, 1))
        except Exception:
            dump(ARGS.name + '-failure.json', dict(traceback=traceback.format_exc()))
            raise


def main():
    global ARGS
    p = argparse.ArgumentParser()
    p.add_argument('--out', required=True)
    p.add_argument('--name', required=True)
    p.add_argument('--mode', choices=['structure', 'topology', 'images', 'full', 'prototype', 'components', 'layout', 'viewport'], required=True)
    p.add_argument('--object', default='terrain_main')
    ARGS = p.parse_args(sys.argv[sys.argv.index('--') + 1:])
    Path(ARGS.out).mkdir(parents=True, exist_ok=True)
    if ARGS.mode == 'topology':
        import re
        rows = []
        for obj in bpy.data.objects:
            if obj.type != 'MESH' or not re.search(r'needle|twig|grass_medium_01|moss_patch_0[123]', obj.name):
                continue
            mesh = obj.data
            row = dict(object=obj.name, scope='raw representative mesh; exact-position welding', **mesh_stats(mesh))
            if len(mesh.vertices) > 300000:
                row['error'] = 'diagnostic_vertex_limit'
                rows.append(row)
                continue
            positions = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
            mesh.vertices.foreach_get('co', positions)
            _, remap = np.unique(positions.reshape((-1, 3)).view(np.uint32), axis=0, return_inverse=True)
            parent = list(range(int(remap.max()) + 1)) if len(remap) else []
            def root(v):
                while parent[v] != v:
                    parent[v] = parent[parent[v]]
                    v = parent[v]
                return v
            edges = np.empty(len(mesh.edges)*2, dtype=np.int32)
            mesh.edges.foreach_get('vertices', edges)
            for a, b in remap[edges].reshape((-1, 2)):
                parent[root(int(b))] = root(int(a))
            triangles = collections.Counter()
            for poly in mesh.polygons:
                triangles[root(int(remap[poly.vertices[0]]))] += max(0, poly.loop_total - 2)
            row.update(component_count=len(triangles),
                triangle_count_histogram=dict(collections.Counter(triangles.values())),
                max_component_triangles=max(triangles.values(), default=0))
            rows.append(row)
        dump('topology.json', rows)
        print('TOPOLOGY_DONE', len(rows), flush=True)
        return
    if ARGS.mode == 'images':
        rows = []
        paths = sorted(set(bpy.path.abspath(i.filepath, library=i.library) for i in bpy.data.images if i.filepath))
        for path in paths:
            item = dict(path=path)
            if not Path(path).is_file():
                item['error'] = 'not_external_file'
                rows.append(item)
                continue
            image = None
            try:
                before = time.monotonic()
                image = bpy.data.images.load(path, check_existing=False)
                image.colorspace_settings.name = 'Non-Color'
                width, height = image.size
                item.update(width=width, height=height, channels=image.channels, depth=image.depth)
                if 'alpha' in Path(path).name.lower() or 'diff' in Path(path).name.lower():
                    pixels = np.empty(len(image.pixels), dtype=np.float32)
                    image.pixels.foreach_get(pixels)
                    data = pixels.reshape((-1, 4))
                    item.update(alpha_min=float(data[:, 3].min()), alpha_max=float(data[:, 3].max()),
                        alpha_below_one=int(np.count_nonzero(data[:, 3] < 1)), texels=len(data))
                    if 'alpha' in Path(path).name.lower():
                        item.update(red_mean=float(data[:, 0].mean()),
                            red_coverage={str(c): float(np.mean(data[:, 0] >= c)) for c in (0.3333, 0.5, 0.6667)})
                    del pixels, data
                item['seconds'] = time.monotonic() - before
            except Exception:
                item['error'] = traceback.format_exc()
            finally:
                if image:
                    bpy.data.images.remove(image)
            rows.append(item)
            dump('images.json', rows)
        print('IMAGES_DONE', len(rows), flush=True)
        return
    if ARGS.mode == 'structure':
        sys.path.insert(0, str(Path(__file__).parent))
        import inspect_scene
        saved = sys.argv
        sys.argv = [saved[0], '--', '--out', ARGS.out]
        inspect_scene.main()
        sys.argv = saved
        extra = dict(scenes={}, objects={}, node_flags={}, drivers=[], exporter={})
        for scene in bpy.data.scenes:
            extra['scenes'][scene.name] = dict(frame=scene.frame_current,
                simplify=scene.render.use_simplify,
                subdivision_render=scene.render.simplify_subdivision_render,
                children_render=scene.render.simplify_child_particles_render,
                layers=[dict(name=l.name, use=l.use) for l in scene.view_layers])
        for obj in bpy.data.objects:
            extra['objects'][obj.name] = dict(visible_camera=obj.visible_camera,
                visible_shadow=obj.visible_shadow, hide_render=obj.hide_render,
                modifiers=[dict(name=m.name, type=m.type,
                    ratio=getattr(m, 'ratio', None)) for m in obj.modifiers])
        for group in bpy.data.node_groups:
            extra['node_flags'][group.name] = [dict(name=n.name, type=n.bl_idname,
                **{a: getattr(n, a) for a in ('input_type','data_type','domain') if hasattr(n,a)}) for n in group.nodes]
        for owner in list(bpy.data.objects) + list(bpy.data.node_groups):
            if owner.animation_data:
                for d in owner.animation_data.drivers:
                    extra['drivers'].append(dict(owner=owner.name,path=d.data_path,expression=d.driver.expression))
        try:
            import io_scene_gltf2
            extra['exporter'] = dict(path=io_scene_gltf2.__file__)
        except ImportError as e:
            extra['exporter'] = dict(error=str(e))
        dump('structure-extra.json', extra)
        return
    scene = bpy.data.scenes['main_scene']
    if ARGS.mode in ('prototype', 'components'):
        scene = bpy.data.scenes.new('IndependentPrototype')
        scene.collection.objects.link(bpy.data.objects[ARGS.object])
        cam = bpy.data.objects.new('AuditCamera', bpy.data.cameras.new('AuditCamera'))
        scene.collection.objects.link(cam)
        scene.camera = cam
        if ARGS.mode == 'components':
            # Inspect the existing output's last realization only. No filtering,
            # density change, or change to preceding procedural construction.
            for mod in bpy.data.objects[ARGS.object].modifiers:
                if mod.type != 'NODES' or not mod.node_group:
                    continue
                group = mod.node_group
                for output in [n for n in group.nodes if n.bl_idname == 'NodeGroupOutput' and n.is_active_output]:
                    for target in output.inputs:
                        for link in list(target.links):
                            node = link.from_node
                            if node.bl_idname == 'GeometryNodeRealizeInstances':
                                incoming = list(node.inputs['Geometry'].links)
                                if len(incoming) != 1:
                                    raise RuntimeError('Final Realize geometry input is ambiguous')
                                group.links.new(incoming[0].from_socket, target)
                                SUPPRESSED.append('diagnostic bypass final Realize: ' + group.name + '/' + node.name)
    if ARGS.mode in ('layout', 'viewport'):
        for obj in bpy.data.scenes['trees'].objects:
            for mod in obj.modifiers:
                if mod.type == 'NODES':
                    mod.show_render = mod.show_viewport = False
                    SUPPRESSED.append(obj.name + '/' + mod.name)
    print('AUDIT_BEGIN', ARGS.name, bpy.app.version_string, flush=True)
    if ARGS.mode == 'viewport':
        bpy.context.window.scene = scene
        collect(bpy.context.evaluated_depsgraph_get())
    else:
        scene.use_nodes = False
        # Geometry only. Preserve source simplify and modifier settings.
        for layer in scene.view_layers:
            layer.use = layer == scene.view_layers[0]
        scene.render.resolution_x = scene.render.resolution_y = 1
        scene.render.resolution_percentage = 100
        bpy.utils.register_class(AuditEngine)
        scene.render.engine = AuditEngine.bl_idname
        bpy.ops.render.render(scene=scene.name)
    if not (Path(ARGS.out) / (ARGS.name + '.json')).is_file():
        raise RuntimeError('Audit result missing')


if __name__ == '__main__':
    main()
