"""Render new source-graph conversions on real component geometry, in one batch.

Reuses frozen source snapshots and prior pine_bark/pine_twig qualifications;
screens only newly converted materials. No full forest render or Cook.
"""
import argparse
import importlib.util
import json
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

spec = importlib.util.spec_from_file_location('bark_normal_pilot', Path(__file__).with_name('bark-normal-pilot.py'))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
sys.path.insert(0, str(Path(__file__).resolve().parent))
from geometry_candidates import normalize_uv


def make_material(descriptor, document, directory, uv_name):
    material = bpy.data.materials.new('Screen-' + descriptor['name'])
    material.use_nodes = True
    tree = material.node_tree
    tree.nodes.clear()
    refs = []
    graph = descriptor['extras']['eengineAppearance']

    def constant(value):
        if len(value) == 4:
            return [constant([v]) for v in value]
        if len(value) == 1:
            node = tree.nodes.new('ShaderNodeValue')
            node.outputs[0].default_value = value[0]
        else:
            node = tree.nodes.new('ShaderNodeCombineXYZ')
            for i, component in enumerate(value[:3]):
                node.inputs[i].default_value = component
        return node.outputs[0]

    def math_node(operation, args):
        node = tree.nodes.new('ShaderNodeMath')
        node.operation = operation
        for index, arg in enumerate(args):
            tree.links.new(arg, node.inputs[index])
        return node.outputs[0]

    def channels(socket, width):
        if width == 1:
            return [socket]
        if width == 4:
            return socket
        node = tree.nodes.new('ShaderNodeSeparateXYZ')
        tree.links.new(socket, node.inputs[0])
        return list(node.outputs)[:width]

    def combine(parts):
        if len(parts) == 4:
            return parts
        if len(parts) == 1:
            return parts[0]
        node = tree.nodes.new('ShaderNodeCombineXYZ')
        for index, part in enumerate(parts[:3]):
            tree.links.new(part, node.inputs[index])
        return node.outputs[0]

    for node in graph['nodes']:
        kind, width = node['kind'], node['width']
        if kind == 'constant' or kind == 'parameter':
            socket = constant(node['value'])
        elif kind == 'input':
            name = node['name']
            if name in ('uv0', 'uv1'):
                uv = tree.nodes.new('ShaderNodeUVMap')
                uv.uv_map = uv_name if name == 'uv0' else 'PineAuxUV'
                separate = tree.nodes.new('ShaderNodeSeparateXYZ')
                tree.links.new(uv.outputs[0], separate.inputs[0])
                socket = combine([separate.outputs[0], math_node('SUBTRACT', [constant([1]), separate.outputs[1]])])
            elif name == 'vertexColor':
                attr = tree.nodes.new('ShaderNodeVertexColor')
                attr.layer_name = descriptor['extras']['pineSource'].get('vertexColorLayer') or 'Col'
                socket = attr.outputs['Color']
            elif name == 'worldPosition':
                geometry = tree.nodes.new('ShaderNodeNewGeometry')
                separate = tree.nodes.new('ShaderNodeSeparateXYZ')
                tree.links.new(geometry.outputs['Position'], separate.inputs[0])
                socket = combine([separate.outputs[0], separate.outputs[2], math_node('MULTIPLY', [separate.outputs[1], constant([-1])])])
            else:
                raise RuntimeError('Unsupported visual input: ' + name)
        elif kind == 'swizzle':
            source = graph['nodes'][node['source']]
            parts = channels(refs[node['source']], source['width'])
            socket = combine([parts[i] for i in node['channels']])
        elif kind == 'combine':
            parts = []
            for ref in node['sources']:
                parts += channels(refs[ref], graph['nodes'][ref]['width'])
            socket = combine(parts)
        elif kind == 'operation':
            args = [channels(refs[i], graph['nodes'][i]['width']) for i in node['args']]
            operation = node['op']
            parts = []
            for channel in range(width):
                values = [a[0 if len(a) == 1 else channel] for a in args]
                if operation == 'mix':
                    delta = math_node('SUBTRACT', [values[1], values[0]])
                    result = math_node('ADD', [values[0], math_node('MULTIPLY', [delta, values[2]])])
                elif operation == 'clamp':
                    result = math_node('MINIMUM', [math_node('MAXIMUM', values[:2]), values[2]])
                else:
                    result = math_node({'add': 'ADD', 'subtract': 'SUBTRACT', 'multiply': 'MULTIPLY',
                        'divide': 'DIVIDE', 'max': 'MAXIMUM', 'min': 'MINIMUM', 'sqrt': 'SQRT', 'abs': 'ABSOLUTE',
                        'pow': 'POWER', 'sin': 'SINE', 'cos': 'COSINE'}[operation], values)
                parts.append(result)
            socket = combine(parts)
        elif kind == 'texture':
            binding = node['binding']
            texture = document['textures'][binding['texture']]
            path = directory / document['images'][texture['source']]['uri']
            image = bpy.data.images.load(str(path), check_existing=False)
            image.colorspace_settings.name = 'sRGB' if binding['decode'] == 'srgb-rgb' else 'Non-Color'
            image.alpha_mode = 'CHANNEL_PACKED'
            tex = tree.nodes.new('ShaderNodeTexImage')
            tex.image = image
            uv = channels(refs[node['uv']], graph['nodes'][node['uv']]['width'])
            coord = combine([uv[0], math_node('SUBTRACT', [constant([1]), uv[1]])])
            tree.links.new(coord, tex.inputs['Vector'])
            split = tree.nodes.new('ShaderNodeSeparateColor')
            split.mode = 'RGB'
            tree.links.new(tex.outputs['Color'], split.inputs['Color'])
            socket = [*list(split.outputs)[:3], tex.outputs['Alpha']]
        else:
            raise RuntimeError('Unsupported graph kind: ' + kind)
        refs.append(socket)
    output = graph['outputs']
    p = tree.nodes.new('ShaderNodeBsdfPrincipled')
    for source, target in [('baseColor', 'Base Color'), ('roughness', 'Roughness'), ('metallic', 'Metallic'), ('ior', 'IOR')]:
        tree.links.new(refs[output[source]], p.inputs[target])
    level = math_node('MULTIPLY', [refs[output['specularWeight']], constant([.5])])
    tree.links.new(level, p.inputs['Specular IOR Level'])
    # Explicit normal vectors are tangent values; encode for Blender's normal
    # mapper with the source UV0 basis, exactly as existing NativeSurface does.
    signed = channels(refs[output['normalTS']], 3)
    encoded = combine([math_node('ADD', [math_node('MULTIPLY', [v, constant([.5])]), constant([.5])]) for v in signed])
    normal = tree.nodes.new('ShaderNodeNormalMap')
    normal.uv_map = uv_name
    tree.links.new(encoded, normal.inputs['Color'])
    tree.links.new(normal.outputs[0], p.inputs['Normal'])
    surface = p.outputs[0]
    if 'translucencyColor' in output:
        trans = tree.nodes.new('ShaderNodeBsdfTranslucent')
        tree.links.new(refs[output['translucencyColor']], trans.inputs['Color'])
        tree.links.new(normal.outputs[0], trans.inputs['Normal'])
        add = tree.nodes.new('ShaderNodeAddShader')
        tree.links.new(surface, add.inputs[0])
        tree.links.new(trans.outputs[0], add.inputs[1])
        transparent = tree.nodes.new('ShaderNodeBsdfTransparent')
        mix = tree.nodes.new('ShaderNodeMixShader')
        tree.links.new(refs[output['alpha']], mix.inputs[0])
        tree.links.new(transparent.outputs[0], mix.inputs[1])
        tree.links.new(add.outputs[0], mix.inputs[2])
        surface = mix.outputs[0]
    out = tree.nodes.new('ShaderNodeOutputMaterial')
    tree.links.new(surface, out.inputs['Surface'])
    return material


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--library', required=True)
    parser.add_argument('--materials', required=True)
    parser.add_argument('--only', default='')
    parser.add_argument('--resume')
    parser.add_argument('--replace', action='store_true')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out, materials = Path(args.out), Path(args.materials)
    library = json.loads(Path(args.library).read_text(encoding='utf8'))
    document = json.loads((materials / 'materials.gltf.json').read_text(encoding='utf8'))
    manifest = {}
    for entry in library['objects']:
        report = json.loads(Path(entry['report']).read_text(encoding='utf8'))
        for mesh in report['meshes']:
            for name in mesh['materials']:
                if name and name not in manifest:
                    manifest[name] = entry
    result = {'schema': 'pine-forest-material-visual-screen-v1', 'size': 384, 'samples': 32,
              'scope': 'Cycles numeric graph conversion screen, not native GPU qualification', 'materials': []}
    if args.resume:
        result = json.loads(Path(args.resume).read_text(encoding='utf8'))
        result['resumed_from'] = args.resume
        if args.replace:
            result['materials'] = [r for r in result['materials'] if r['name'] not in args.only.split(',')]
    original_scene = bpy.context.scene
    for descriptor in document['materials']:
        name = descriptor['name']
        if name in [r['name'] for r in result['materials']]:
            continue
        if name in ('pine_bark', 'pine_twig') or args.only and name not in args.only.split(','):
            continue
        entry = manifest[name]
        with bpy.data.libraries.load(entry['snapshot'], link=False) as (_, destination):
            destination.scenes = ['PinePrototypeSnapshot']
        scene, = destination.scenes
        bpy.context.window.scene = scene
        candidates = [o for o in scene.objects if o.type == 'MESH' and any(m and m.name == name for m in o.data.materials)]
        obj = max(candidates, key=lambda o: sum(p.area for p in o.data.polygons if o.data.materials[p.material_index] and o.data.materials[p.material_index].name == name))
        for other in list(scene.objects):
            if other != obj:
                bpy.data.objects.remove(other, do_unlink=True)
        normalize_uv(obj.data)
        # Bound near material view to true material faces, no surrogate sphere.
        slot = next(i for i, m in enumerate(obj.data.materials) if m and m.name == name)
        source = obj.data.materials[slot]
        mesh = obj.data
        mesh.calc_loop_triangles()
        matching = [t for t in mesh.loop_triangles if t.material_index == slot]
        anchor = max(matching, key=lambda t: t.area)
        center = obj.matrix_world @ anchor.center
        direction = (obj.matrix_world.to_3x3() @ anchor.normal).normalized()
        if len(mesh.uv_layers) < 2:
            uv = mesh.uv_layers.new(name='PineAuxUV')
        else:
            mesh.uv_layers[1].name = 'PineAuxUV'
        # Same finite BOX coordinates as geometry exporter; path/river masks for
        # terrain are retained independently rather than packed into base color.
        uv = mesh.uv_layers['PineAuxUV']
        for polygon in mesh.polygons:
            normal = polygon.normal
            axis = max(range(3), key=lambda i: abs(normal[i]))
            for corner in polygon.loop_indices:
                co = mesh.vertices[mesh.loops[corner].vertex_index].co
                uv.data[corner].uv = (co[1] * (-1 if normal.x < 0 else 1), co[2]) if axis == 0 else (
                    (co[0] * (-1 if normal.y > 0 else 1), co[2]) if axis == 1 else (co[1] * (-1 if normal.z > 0 else 1), co[0]))
        if name == 'main_terrain':
            # Keep the diagnostic bounded; terrain displacement is checked by its
            # dedicated geometry bake, not by this un-displaced material view.
            for corner in range(len(mesh.loops)):
                vertex = mesh.loops[corner].vertex_index
                uv.data[corner].uv = (mesh.color_attributes['path'].data[vertex].color[0], mesh.color_attributes['river'].data[vertex].color[0])
        candidate = make_material(descriptor, document, materials, mesh.uv_layers[0].name)
        camera, sun = helper.setup(scene, 384, 32)
        camera.location = center + direction * 10
        camera.rotation_euler = (-direction).to_track_quat('-Z', 'Y').to_euler()
        bounds = np.array([list(obj.matrix_world @ Vector(c)) for c in obj.bound_box])
        scale = min(1.5, max(.15, float(np.linalg.norm(bounds.max(axis=0) - bounds.min(axis=0))) * .5))
        camera.data.ortho_scale = scale
        side = camera.rotation_euler.to_matrix() @ Vector((1, 0, 0))
        rows, baseline = [], {}
        folder = out / name
        folder.mkdir(exist_ok=False)
        for label, material in [('source', source), ('candidate', candidate)]:
            obj.data.materials[slot] = material
            for case, light in [('near', direction), ('grazing', (side + direction * .2).normalized()), ('backlit', (-direction + side * .2).normalized())]:
                sun.rotation_euler = (-light).to_track_quat('-Z', 'Y').to_euler()
                pixels, seconds = helper.capture(scene, folder / (label + '-' + case), 384)
                if label == 'source':
                    baseline[case] = pixels
                row = {'material': label, 'case': case, 'seconds': seconds, **helper.metrics(pixels, baseline[case])}
                if not row['finite']:
                    raise RuntimeError('Nonfinite material output: ' + name)
                rows.append(row)
        result['materials'].append({'name': name, 'source_snapshot': entry['snapshot'],
            'ortho_scale': scale, 'triangles': len(matching), 'results': rows,
            'status': 'rendered_visual_review_pending'})
        (out / 'comparison.json').write_text(json.dumps(result, indent=2), encoding='utf8')
        print('FOREST_MATERIAL_SCREEN_DONE', name, flush=True)
        bpy.context.window.scene = original_scene
        for other in list(scene.objects):
            bpy.data.objects.remove(other, do_unlink=True)
        bpy.data.scenes.remove(scene)
        # Release loaded IDs after every prototype, rather than retain all 4K
        # source images and converted node graphs for this batch.
        for collection in (bpy.data.meshes, bpy.data.materials, bpy.data.node_groups, bpy.data.images):
            for item in list(collection):
                if item.users == 0:
                    collection.remove(item)


if __name__ == '__main__':
    main()
