"""Tiny synthetic Blender exporter oracles. Does not load/export forest assets."""
import argparse
import json
import sys
import time
from pathlib import Path

import bpy


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--out', required=True)
    args = p.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    scene = bpy.data.scenes.new('exporter-oracle')
    bpy.context.window.scene = scene
    mesh = bpy.data.meshes.new('quad')
    mesh.from_pydata([(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], [], [(0, 1, 2, 3)])
    uv = mesh.attributes.new('UVMap', 'FLOAT_VECTOR', 'CORNER')
    uv.data.foreach_set('vector', [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0])
    obj = bpy.data.objects.new('quad', mesh)
    scene.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    material = bpy.data.materials.new('attribute-uv')
    material.use_nodes = True
    mesh.materials.append(material)
    nodes = material.node_tree.nodes
    attribute = nodes.new('ShaderNodeAttribute')
    attribute.attribute_name = 'UVMap'
    texture = nodes.new('ShaderNodeTexImage')
    image = bpy.data.images.new('fixture-image', width=2, height=2)
    image.filepath_raw = str(out / 'fixture.png')
    image.file_format = 'PNG'
    image.save()
    texture.image = image
    material.node_tree.links.new(attribute.outputs['Vector'], texture.inputs['Vector'])
    material.node_tree.links.new(texture.outputs['Color'], nodes.get('Principled BSDF').inputs['Base Color'])
    def export(name):
        path = out / (name + '.gltf')
        bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLTF_SEPARATE',
            use_active_scene=True, export_apply=True, export_materials='EXPORT')
        d = json.loads(path.read_text(encoding='utf8'))
        primitives = [p for m in d.get('meshes', []) for p in m['primitives']]
        return {'triangles': sum(d['accessors'][p['indices']]['count'] // 3 for p in primitives),
                'attributes': [p['attributes'] for p in primitives],
                'material_count': len(d.get('materials', [])), 'document': d}
    uv_export = export('attribute-uv')
    assert all('TEXCOORD_0' in a for a in uv_export['attributes']), uv_export
    # A synthetic Is Viewport switch has two triangles in VIEWPORT, twelve in RENDER.
    group = bpy.data.node_groups.new('render-switch', 'GeometryNodeTree')
    group.interface.new_socket(name='Geometry', in_out='INPUT', socket_type='NodeSocketGeometry')
    group.interface.new_socket(name='Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')
    input_node = group.nodes.new('NodeGroupInput')
    output_node = group.nodes.new('NodeGroupOutput')
    is_viewport = group.nodes.new('GeometryNodeIsViewport')
    cube = group.nodes.new('GeometryNodeMeshCube')
    switch = group.nodes.new('GeometryNodeSwitch')
    switch.input_type = 'GEOMETRY'
    group.links.new(is_viewport.outputs[0], switch.inputs['Switch'])
    group.links.new(input_node.outputs['Geometry'], switch.inputs['True'])
    group.links.new(cube.outputs['Mesh'], switch.inputs['False'])
    group.links.new(switch.outputs['Output'], output_node.inputs['Geometry'])
    modifier = obj.modifiers.new('render-switch', 'NODES')
    modifier.node_group = group
    dg = bpy.context.evaluated_depsgraph_get()
    evaluated = obj.evaluated_get(dg)
    viewport_triangles = sum(len(p.vertices) - 2 for p in evaluated.data.polygons)
    result = {'scope': 'synthetic scene only; no forest conversion or render pixels',
              'blender': bpy.app.version_string, 'uv_layers': [u.name for u in mesh.uv_layers],
              'generic_uv_export': {k: v for k, v in uv_export.items() if k != 'document'},
              'viewport_mode': dg.mode, 'viewport_triangles': viewport_triangles}
    class Oracle(bpy.types.RenderEngine):
        bl_idname = 'PINE_EXPORTER_ORACLE'
        bl_label = 'Pine synthetic exporter oracle'
        def render(self, depsgraph):
            result['render_mode'] = depsgraph.mode
            result['render_triangles'] = sum(
                len(p.vertices) - 2 for i in depsgraph.object_instances
                if i.show_self and i.object.type == 'MESH' for p in i.object.data.polygons)
            self.end_result(self.begin_result(0, 0, 1, 1))
    bpy.utils.register_class(Oracle)
    scene.render.engine = Oracle.bl_idname
    scene.render.resolution_x = scene.render.resolution_y = 1
    scene.render.resolution_percentage = 100
    camera = bpy.data.objects.new('fixture-camera', bpy.data.cameras.new('fixture-camera'))
    scene.collection.objects.link(camera)
    scene.camera = camera
    bpy.ops.render.render(scene=scene.name)
    switch_export = export('render-switch')
    result['apply_modifiers_export_triangles'] = switch_export['triangles']
    assert result['viewport_mode'] == 'VIEWPORT' and viewport_triangles == 2, result
    assert result['render_mode'] == 'RENDER' and result['render_triangles'] == 12, result
    assert switch_export['triangles'] == 2, result
    result.update(status='passed', seconds=time.monotonic() - start)
    (out / 'result.json').write_text(json.dumps(result, indent=2), encoding='utf8')
    print('EXPORTER_ORACLE_DONE', result, flush=True)


if __name__ == '__main__':
    main()
