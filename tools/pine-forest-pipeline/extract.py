"""Extract one Render-evaluated prototype into an independent Blender snapshot.

Source shaders and every Mesh attribute are retained. Geometry sharing inside
the source is recorded before an optional single-prototype join in later tools.
No source modifier is suppressed and the original file is never saved.
"""
import argparse
import json
import sys
import time
import traceback
from pathlib import Path

import bpy
from mathutils import Matrix

ARGS = None
REPORT = None
SNAPSHOT = None
BYPASSES = []


class ExtractEngine(bpy.types.RenderEngine):
    bl_idname = 'PINE_RENDER_EXTRACT'
    bl_label = 'Pine Render prototype extractor'

    def render(self, depsgraph):
        try:
            self.extract(depsgraph)
        except Exception:
            (Path(ARGS.out) / 'failure.json').write_text(json.dumps({
                'object': ARGS.object, 'mode': depsgraph.mode,
                'traceback': traceback.format_exc()}), encoding='utf8')
            raise

    def extract(self, depsgraph):
        global REPORT
        if depsgraph.mode != 'RENDER':
            raise RuntimeError('Prototype extraction requires RENDER depsgraph')
        started = time.monotonic()
        print('EXTRACT_RENDER_BEGIN', depsgraph.mode, flush=True)
        source = bpy.data.objects[ARGS.object]
        inverse = source.matrix_world.inverted()
        unique = {}
        components = []
        logical_triangles = 0
        for instance in depsgraph.object_instances:
            if not instance.show_self or instance.object.type != 'MESH':
                continue
            # Terrain carries both its own mesh and the complete authored
            # scatter. Root placements are frozen separately in roots.f32.bin;
            # this task exports only the global surface, never realizes them.
            if ARGS.object == 'terrain_main' and (
                    instance.is_instance or instance.object.original != source):
                continue
            evaluated = instance.object
            mesh = evaluated.data
            if not len(mesh.polygons):
                continue
            key = mesh.as_pointer()
            triangles = sum(p.loop_total - 2 for p in mesh.polygons)
            logical_triangles += triangles
            if key not in unique:
                copy = mesh.copy()
                unique[key] = copy
            copy = unique[key]
            obj = bpy.data.objects.new(f'{ARGS.object}-part-{len(components):05d}', copy)
            SNAPSHOT.collection.objects.link(obj)
            obj.matrix_world = inverse @ instance.matrix_world
            components.append({'object': obj.name, 'mesh': copy.name,
                'source_object': evaluated.original.name,
                'matrix': [list(row) for row in obj.matrix_world],
                'persistent_id': list(instance.persistent_id), 'triangles': triangles})
        if not components:
            raise RuntimeError('No Render mesh components for ' + ARGS.object)
        assets = json.loads(Path(ARGS.assets).read_text(encoding='utf8'))
        audited = next(a for a in assets if a['blender_object'] == ARGS.object)
        expected = audited['evaluated_triangles']
        expected_scope = 'main Render audit per prototype'
        if expected == 'unknown' and source.type == 'MESH' and not source.modifiers:
            expected = audited['raw_triangles']
            expected_scope = 'static library component without modifiers; independently Render-evaluated here, raw used only as crosscheck'
        if expected == 'unknown':
            component_audit = json.loads(Path(ARGS.component_audit).read_text(encoding='utf8'))
            measured = {m['triangles'] for m in component_audit['meshes'].values()
                        if m['object'] == ARGS.object}
            if len(measured) != 1:
                raise RuntimeError('No unambiguous previously measured Render component: ' + ARGS.object)
            expected = measured.pop()
            expected_scope = 'independently crosschecked main pine_01 Render component audit, not raw mesh'
        if logical_triangles != expected:
            raise RuntimeError(f'Render triangle mismatch {ARGS.object}: {logical_triangles} != {expected}')
        snapshot_path = Path(ARGS.out) / 'prototype.blend'
        print('EXTRACT_SNAPSHOT_WRITE', len(components), logical_triangles, flush=True)
        bpy.data.libraries.write(str(snapshot_path), {SNAPSHOT}, path_remap='ABSOLUTE', fake_user=True, compress=True)
        REPORT = {'schema': 'pine-render-prototype-v1', 'object': ARGS.object,
                  'source': bpy.data.filepath, 'mode': depsgraph.mode,
                  'triangles': logical_triangles, 'expected_triangles': expected,
                  'expected_scope': expected_scope,
                  'selection': 'ordinary terrain surface only; scatter separately retained in source manifest' if ARGS.object == 'terrain_main' else 'complete isolated prototype component closure',
                  'final_realize_bypasses': BYPASSES,
                  'unique_meshes': len(unique), 'components': components,
                  'meshes': [{ 'name': m.name, 'vertices': len(m.vertices),
                    'triangles': sum(p.loop_total - 2 for p in m.polygons),
                    'materials': [mat.name if mat else None for mat in m.materials],
                    'attributes': [{'name': a.name, 'domain': a.domain, 'type': a.data_type} for a in m.attributes]}
                    for m in unique.values()],
                  'snapshot': str(snapshot_path), 'snapshot_bytes': snapshot_path.stat().st_size,
                  'snapshot_sha256': 'pending external hash after process exit',
                  'seconds': time.monotonic() - started,
                  'scope': 'one original Render prototype, pre-Cycles shader displacement; source shaders/attributes retained',
                  'status': 'extracted_not_material_converted'}
        (Path(ARGS.out) / 'prototype.json').write_text(json.dumps(REPORT, indent=2), encoding='utf8')
        self.end_result(self.begin_result(0, 0, 1, 1))


def main():
    global ARGS, SNAPSHOT
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--object', required=True)
    parser.add_argument('--assets', default='D:/shu/engine/tools/pine-forest-audit/results-2026-11-14/assets.json')
    parser.add_argument('--components', action='store_true')
    parser.add_argument('--component-audit', default='D:/data/opensourceModel/forest/audit-2026-11-14-independent/components-pine_01.json')
    ARGS = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    print('EXTRACT_SCRIPT_BEGIN', ARGS.object, flush=True)
    Path(ARGS.out).mkdir(parents=True, exist_ok=True)
    if (Path(ARGS.out) / 'prototype.blend').exists():
        raise RuntimeError('Refusing to replace an existing prototype snapshot')
    if ARGS.components:
        for modifier in bpy.data.objects[ARGS.object].modifiers:
            if modifier.type != 'NODES' or not modifier.node_group:
                continue
            group = modifier.node_group
            for output in [n for n in group.nodes if n.bl_idname == 'NodeGroupOutput' and n.is_active_output]:
                for socket in output.inputs:
                    for link in list(socket.links):
                        node = link.from_node
                        if node.bl_idname == 'GeometryNodeRealizeInstances':
                            incoming = list(node.inputs['Geometry'].links)
                            if len(incoming) != 1:
                                raise RuntimeError('Ambiguous final Realize input')
                            group.links.new(incoming[0].from_socket, socket)
                            BYPASSES.append(group.name + '/' + node.name)
        if not BYPASSES:
            raise RuntimeError('Requested component extraction but no final Realize was found')
    scene = bpy.data.scenes.new('PinePrototypeEvaluation')
    scene.collection.objects.link(bpy.data.objects[ARGS.object])
    camera = bpy.data.objects.new('ExtractCamera', bpy.data.cameras.new('ExtractCamera'))
    scene.collection.objects.link(camera)
    scene.camera = camera
    scene.frame_current = 37
    scene.render.resolution_x = scene.render.resolution_y = 1
    scene.render.resolution_percentage = 100
    SNAPSHOT = bpy.data.scenes.new('PinePrototypeSnapshot')
    SNAPSHOT.world = bpy.data.scenes['main_scene'].world
    print('EXTRACT_SCENES_READY', flush=True)
    bpy.utils.register_class(ExtractEngine)
    scene.render.engine = ExtractEngine.bl_idname
    try:
        bpy.ops.render.render(scene=scene.name)
    except Exception:
        (Path(ARGS.out) / 'failure.json').write_text(json.dumps({'object': ARGS.object, 'traceback': traceback.format_exc()}), encoding='utf8')
        raise
    if REPORT is None:
        raise RuntimeError('Prototype extraction result missing')
    print('PROTOTYPE_EXTRACT_DONE', ARGS.object, REPORT['triangles'], REPORT['snapshot_bytes'], flush=True)


if __name__ == '__main__':
    main()
