"""Bounded shared normal/color lookups for the forest's material source graphs.

External Blender nodes/baker own numerical filtering. This does not bake light,
realize vegetation or replace the source file. Existing pine bark is reused.
"""
import argparse
import importlib.util
import json
import sys
from pathlib import Path

import bpy
import numpy as np

spec = importlib.util.spec_from_file_location('bark_normal_pilot', Path(__file__).with_name('bark-normal-pilot.py'))
bark = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bark)


def trace_image(socket):
    node = bark.linked(socket).node
    if node.type == 'REROUTE':
        return trace_image(node.inputs[0])
    if node.type != 'TEX_IMAGE':
        raise RuntimeError('Expected image input for baked normal: ' + node.name)
    return node


def normal_material(normal, height, distance):
    material = bpy.data.materials.new('PineAuxNormalSource')
    material.use_nodes = True
    tree = material.node_tree
    image = tree.nodes.new('ShaderNodeTexImage')
    image.image = trace_image(normal.inputs['Color']).image
    mapper = tree.nodes.new('ShaderNodeNormalMap')
    mapper.name = 'Normal Map'
    mapper.uv_map = 'UVMap'
    tree.links.new(image.outputs['Color'], mapper.inputs['Color'])
    height_image = tree.nodes.new('ShaderNodeTexImage')
    height_image.image = trace_image(height).image
    displacement = tree.nodes.new('ShaderNodeDisplacement')
    displacement.name = 'Displacement'
    displacement.space = 'OBJECT'
    displacement.inputs['Scale'].default_value = distance
    tree.links.new(height_image.outputs['Color'], displacement.inputs['Height'])
    return material


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--resume')
    parser.add_argument('--reuse-bakes')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    scene = bpy.data.scenes.new('ForestAuxBakes')
    bpy.context.window.scene = scene
    camera, _ = bark.setup(scene, 2048, 1)
    tile = bark.tile_mesh(scene, (1.0736803682391594, 1.1800702641230485))
    report = {'schema': 'pine-forest-material-aux-v1', 'normal_overrides': {}, 'curve_overrides': {},
        'world_lookup': None, 'profile': 'shared tile/lookup approximations, not Cycles closure equivalence'}
    if args.resume:
        report = json.loads(Path(args.resume).read_text(encoding='utf8'))
        report['resumed_from'] = args.resume
        for category in ('normal_overrides', 'curve_overrides'):
            for values in report[category].values():
                for value in values.values():
                    if bark.digest(value['path']) != value['sha256']:
                        raise RuntimeError('Previously completed auxiliary asset changed')
    source = json.loads(Path('D:/shu/engine/.local/pine-forest/source-v3/materials.json').read_text())
    names = [m['name'] for m in source if m['publish']]
    for name in names:
        material = bpy.data.materials[name]
        tree = material.node_tree
        overrides = {}
        if name in report['normal_overrides']:
            overrides = report['normal_overrides'][name]
        elif name == 'pine_bark':
            path = Path('D:/data/opensourceModel/forest/pipeline-2026-11-14/bark-normal-selected-v2/combined-normal.png')
            overrides['Normal Map'] = {'path': str(path), 'sha256': bark.digest(path), 'reused': True,
                                       'node_kind': 'NORMAL_MAP', 'size': 2048}
        else:
            branches = []
            for node in tree.nodes:
                if node.type == 'BUMP':
                    upstream = bark.linked(node.inputs['Normal']).node if node.inputs['Normal'].is_linked else None
                    if upstream and upstream.type == 'NORMAL_MAP':
                        branches.append((node.name, upstream, node.inputs['Height'], node.inputs['Distance'].default_value))
            output = tree.nodes.get('Material Output')
            if output and output.inputs['Displacement'].is_linked and material.displacement_method == 'BUMP':
                displacement = bark.linked(output.inputs['Displacement']).node
                if displacement.type == 'DISPLACEMENT':
                    normal = next((n for n in tree.nodes if n.type == 'NORMAL_MAP'), None)
                    if normal:
                        branches.append((normal.name, normal, displacement.inputs['Height'], displacement.inputs['Scale'].default_value))
            for node_name, normal, height, distance in branches:
                folder = out / (name + '-' + node_name.replace(' ', '_'))
                previous = Path(args.reuse_bakes) / folder.name if args.reuse_bakes else None
                if previous and (previous / 'bake.json').is_file():
                    record = json.loads((previous / 'bake.json').read_text(encoding='utf8'))
                    path = previous / 'combined-normal.png'
                    if bark.digest(path) != record['png_sha256']:
                        raise RuntimeError('Previously baked signed-XYZ normal changed')
                    image = bpy.data.images.load(str(path), check_existing=False)
                    image.colorspace_settings.name = 'Non-Color'
                else:
                    folder.mkdir(exist_ok=False)
                    working = normal_material(normal, height, distance)
                    # These sources may contain legitimate back-facing detail.
                    # Preserve XYZ in BC7/data-rgb instead of dropping Z in BC5.
                    image, _, record = bark.bake_tile(scene, working, tile, folder, 2048, distance, .25,
                                                     allow_signed_z=True)
                overrides[node_name] = {'path': bpy.path.abspath(image.filepath), 'sha256': bark.digest(image.filepath),
                    'node_kind': tree.nodes[node_name].type, 'size': 2048, 'bake': record,
                    'semantic': 'data-rgb' if record['nonpositive_tangent_z_texels'] else 'normal-xy',
                    'calibration': 'shared 1.07368 x 1.18007 m tile; per-branch physical scales approximated'}
        if overrides:
            report['normal_overrides'][name] = overrides
        for node in [n for n in tree.nodes if n.type == 'CURVE_RGB']:
            if name in report['curve_overrides']:
                continue
            folder = out / (name + '-curve')
            folder.mkdir(exist_ok=False)
            # Curve inputs in this source are one shared bark image. Rewire its
            # BOX coordinate to a complete UV tile before baking just the color.
            working = material.copy()
            working_tree = working.node_tree
            curve = working_tree.nodes[node.name]
            source_image = trace_image(curve.inputs['Color'])
            source_image.projection = 'FLAT'
            uv = working_tree.nodes.new('ShaderNodeUVMap')
            uv.uv_map = 'UVMap'
            working_tree.links.new(uv.outputs[0], source_image.inputs['Vector'])
            emission = working_tree.nodes.new('ShaderNodeEmission')
            working_tree.links.new(curve.outputs[0], emission.inputs['Color'])
            working_tree.links.new(emission.outputs[0], working_tree.nodes['Material Output'].inputs['Surface'])
            bark.remove_displacement(working)
            tile.data.materials.clear()
            tile.data.materials.append(working)
            image = bpy.data.images.new(name + '-curve-bake', width=2048, height=2048, float_buffer=True, alpha=False)
            image.colorspace_settings.name = 'sRGB'
            target = working_tree.nodes.new('ShaderNodeTexImage')
            target.image = image
            working_tree.nodes.active = target
            bpy.context.view_layer.objects.active = tile
            for obj in scene.objects:
                obj.select_set(obj == tile)
            bpy.ops.object.bake(type='EMIT', uv_layer='UVMap')
            image.file_format = 'PNG'
            image.filepath_raw = str(folder / 'curve-color.png')
            image.save()
            report['curve_overrides'][name] = {node.name: {'path': image.filepath_raw,
                'sha256': bark.digest(image.filepath_raw), 'size': 2048,
                'sample_node': source_image.name, 'decode': 'srgb-rgb'}}
        (out / 'auxiliary.json').write_text(json.dumps(report, indent=2), encoding='utf8')
        print('FOREST_AUX_DONE', name, len(overrides), flush=True)
    # Keep the world-varying fir tint in a shared world-space field. This is a
    # declared 2D slice approximation at 8m, not an exact 3D noise transplant.
    material = bpy.data.materials['fir_twig'].copy()
    tree = material.node_tree
    emission = tree.nodes.new('ShaderNodeEmission')
    tree.links.new(tree.nodes['ColorRamp'].outputs['Color'], emission.inputs['Color'])
    tree.links.new(emission.outputs[0], tree.nodes['Material Output'].inputs['Surface'])
    mesh = tile.data
    for vertex, co in zip(mesh.vertices, [(-128, -128, 8), (128, -128, 8), (128, 128, 8), (-128, 128, 8)]):
        vertex.co = co
    mesh.update()
    tile.data.materials.clear()
    tile.data.materials.append(material)
    image = bpy.data.images.new('FirWorldTintLookup', width=1024, height=1024, float_buffer=True, alpha=False)
    image.colorspace_settings.name = 'Non-Color'
    target = tree.nodes.new('ShaderNodeTexImage')
    target.image = image
    tree.nodes.active = target
    bpy.context.view_layer.objects.active = tile
    for obj in scene.objects:
        obj.select_set(obj == tile)
    bpy.ops.object.bake(type='EMIT', uv_layer='UVMap')
    image.file_format = 'PNG'
    image.filepath_raw = str(out / 'fir-world-noise-ramp.png')
    image.save()
    report['world_lookup'] = {'path': image.filepath_raw, 'sha256': bark.digest(image.filepath_raw),
        'size': 1024, 'world_xy_bounds': [-128, -128, 128, 128], 'blender_z': 8,
        'profile': '2D slice of source 3D noise+ramp, preserves spatial tint but approximates vertical variation'}
    (out / 'auxiliary.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    print('FOREST_AUX_COMPLETE', flush=True)


if __name__ == '__main__':
    main()
