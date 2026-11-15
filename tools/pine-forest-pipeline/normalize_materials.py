"""Export an admitted opaque-PBR Render snapshot through Blender's official exporter.

Complex/layered/foliage shaders are rejected here until their explicit conversion
is implemented. No guessed defaults or silent flattening of those shaders.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path
from urllib.parse import unquote

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
from geometry_candidates import normalize_uv


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    source = json.loads(Path(args.snapshot).with_name('prototype.json').read_text(encoding='utf8'))
    with bpy.data.libraries.load(args.snapshot, link=False) as (data_from, data_to):
        data_to.scenes = ['PinePrototypeSnapshot']
    scene = data_to.scenes[0]
    bpy.context.window.scene = scene
    normalizations, material_sources = {}, {}
    allowed = {'ShaderNodeBsdfPrincipled', 'ShaderNodeOutputMaterial', 'ShaderNodeNormalMap',
               'ShaderNodeTexImage', 'ShaderNodeTexCoord', 'ShaderNodeMapping',
               'ShaderNodeAttribute', 'NodeReroute', 'NodeFrame'}
    for obj in scene.objects:
        if obj.type != 'MESH':
            continue
        normalizations[obj.name] = normalize_uv(obj.data)
        for material in obj.data.materials:
            if material.name in material_sources:
                continue
            if not material.node_tree:
                raise RuntimeError('Unspecified material graph: ' + material.name)
            tree = material.node_tree
            outputs = [n for n in tree.nodes if n.bl_idname == 'ShaderNodeOutputMaterial' and n.is_active_output]
            if len(outputs) != 1:
                raise RuntimeError('Ambiguous output: ' + material.name)
            output = outputs[0]
            if output.inputs['Volume'].is_linked or output.inputs['Displacement'].is_linked:
                raise RuntimeError('Volume/displacement requires explicit conversion: ' + material.name)
            surface = list(output.inputs['Surface'].links)
            if len(surface) != 1 or surface[0].from_node.bl_idname != 'ShaderNodeBsdfPrincipled':
                raise RuntimeError('Layered surface requires explicit conversion: ' + material.name)
            principled = surface[0].from_node
            reachable = set()
            def visit(node):
                if node in reachable:
                    return
                reachable.add(node)
                if node.bl_idname not in allowed or node.mute:
                    raise RuntimeError('Unsupported live graph node: ' + material.name + '/' + node.name)
                for socket in node.inputs:
                    for link in socket.links:
                        visit(link.from_node)
            visit(output)
            if principled.inputs['Alpha'].is_linked or principled.inputs['Alpha'].default_value != 1:
                raise RuntimeError('Nonopaque shader requires explicit coverage recipe: ' + material.name)
            for name in ['Transmission Weight', 'Coat Weight', 'Sheen Weight', 'Subsurface Weight',
                         'Anisotropic', 'Diffuse Roughness', 'Thin Film Thickness']:
                socket = principled.inputs[name]
                if socket.is_linked or socket.default_value != 0:
                    raise RuntimeError('Additional lobe requires explicit recipe: ' + material.name + '/' + name)
            if principled.inputs['Thin Wall'].is_linked or principled.inputs['Thin Wall'].default_value:
                raise RuntimeError('Unexpected thin-wall semantics: ' + material.name)
            if (principled.inputs['Emission Color'].is_linked or
                    any(principled.inputs['Emission Color'].default_value[:3])):
                raise RuntimeError('Unexpected emission: ' + material.name)
            inputs = {}
            for socket in principled.inputs:
                if socket.is_linked:
                    inputs[socket.identifier] = [[l.from_node.name, l.from_socket.identifier] for l in socket.links]
                elif hasattr(socket, 'default_value'):
                    value = socket.default_value
                    inputs[socket.identifier] = value if isinstance(value, (float, int, bool)) else list(value)
            ior, specular = inputs['IOR'], inputs['Specular IOR Level']
            if (not isinstance(ior, (float, int)) or ior < 1 or
                    not isinstance(specular, (float, int)) or not 0 <= specular <= .5 or
                    inputs['Specular Tint'] != [1, 1, 1, 1]):
                raise RuntimeError('IOR/level/tint outside the admitted opaque mapping: ' + material.name)
            material_sources[material.name] = {'principled_inputs': inputs,
                'double_sided': not material.use_backface_culling,
                'live_images': [bpy.path.abspath(n.image.filepath) for n in reachable
                                if n.bl_idname == 'ShaderNodeTexImage' and n.image]}
    path = out / 'prototype.gltf'
    if path.exists():
        raise RuntimeError('Refusing to overwrite source export')
    bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLTF_SEPARATE',
        use_active_scene=True, export_apply=False, export_materials='EXPORT',
        export_texcoords=True, export_normals=True, export_tangents=True,
        export_image_format='AUTO', export_keep_originals=False)
    document = json.loads(path.read_text(encoding='utf8'))
    primitives = [p for m in document['meshes'] for p in m['primitives']]
    count = sum(document['accessors'][p['indices']]['count'] // 3 for p in primitives)
    if count != source['triangles']:
        raise RuntimeError('PBR export changed triangle count')
    exported_materials = {m['name']: m for m in document.get('materials', [])}
    corrections = []
    for name, recipe in material_sources.items():
        material = exported_materials[name]
        if material.get('alphaMode', 'OPAQUE') != 'OPAQUE':
            raise RuntimeError('Unexpected alpha mode')
        if material.get('doubleSided', False) != recipe['double_sided']:
            raise RuntimeError('Double sided was lost')
        if 'Base Color' in recipe['principled_inputs'] and isinstance(recipe['principled_inputs']['Base Color'][0], list):
            if 'baseColorTexture' not in material.get('pbrMetallicRoughness', {}):
                raise RuntimeError('Base texture was lost')
        if 'normalTexture' not in material:
            raise RuntimeError('Pilot source normal map was lost')
        if 'metallicRoughnessTexture' not in material.get('pbrMetallicRoughness', {}):
            raise RuntimeError('Pilot source roughness map was lost')
        inputs = recipe['principled_inputs']
        extensions = material.setdefault('extensions', {})
        # Blender 5.2's export_ior omits IOR when it emits no transmission,
        # volume or specular extension. Preserve the actual dielectric value.
        emitted = extensions.get('KHR_materials_ior', {}).get('ior', 1.5)
        if emitted != inputs['IOR']:
            if 'KHR_materials_ior' in extensions:
                raise RuntimeError('Exporter produced a conflicting IOR: ' + name)
            extensions['KHR_materials_ior'] = {'ior': inputs['IOR']}
            corrections.append({'material': name, 'exporter_effective_ior': emitted, 'source_ior': inputs['IOR']})
        specular = extensions.get('KHR_materials_specular', {}).get('specularFactor', 1)
        if abs(specular - 2 * inputs['Specular IOR Level']) > 1e-7:
            raise RuntimeError('Exporter lost dielectric specular strength: ' + name)
        used = set(document.get('extensionsUsed', [])) | set(extensions)
        if used:
            document['extensionsUsed'] = sorted(used)
        if not extensions:
            del material['extensions']
    path.write_text(json.dumps(document, indent=2) + '\n', encoding='utf8')
    dependencies = []
    for descriptor in document.get('images', []) + document.get('buffers', []):
        file = (out / unquote(descriptor['uri'])).resolve()
        if not file.is_relative_to(out.resolve()):
            raise RuntimeError('Export dependency is not in its output directory')
        if not file.is_file():
            raise RuntimeError('Unresolved exported dependency: ' + str(file))
        with file.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        dependencies.append({'uri': descriptor['uri'], 'bytes': file.stat().st_size, 'sha256': digest})
    report = {'object': source['object'], 'triangles': count, 'normalizations': normalizations,
              'source_materials': material_sources, 'exported_materials': exported_materials,
              'dependencies': dependencies, 'ior_corrections': corrections,
              'status': 'simple_pbr_exported_visual_validation_pending',
              'scope': 'official exporter source conversion pilot, not a general Blender shader compiler'}
    (out / 'material-conversion.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    print('MATERIAL_EXPORT_DONE', source['object'], len(exported_materials), count, flush=True)


if __name__ == '__main__':
    main()
