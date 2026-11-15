"""Read the verified fern Render snapshot and export its unchanged geometry.

Only the audited fern_02 closure is admitted. The sidecar is consumed by the
offline packer; the mesh exporter does not attempt to translate the shader.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

import bpy
from mathutils import Matrix

sys.path.insert(0, str(Path(__file__).resolve().parent))
from geometry_candidates import normalize_uv


def check(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def upstream(socket):
    check(len(socket.links) == 1, 'Expected one link to ' + socket.name)
    link = socket.links[0]
    check(link.is_valid and not link.is_muted and not link.from_node.mute, 'Inactive source link')
    return link.from_socket


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    root = Path(args.out)
    report = json.loads(Path(args.snapshot).with_name('prototype.json').read_text(encoding='utf8'))
    check(report['object'] == 'fern_01_a_lod1' and report['mode'] == 'RENDER', 'Wrong source snapshot')
    with bpy.data.libraries.load(args.snapshot, link=False) as (source, destination):
        destination.scenes = ['PinePrototypeSnapshot']
    scene, = destination.scenes
    bpy.context.window.scene = scene
    obj, = [o for o in scene.objects if o.type == 'MESH']
    check(obj.matrix_world == Matrix.Identity(4), 'Prototype is not in its audited local frame')
    material, = obj.data.materials
    check(material.name == 'fern_02' and not material.use_backface_culling, 'Changed fern material identity or face mode')
    tree = material.node_tree
    output, = [n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL' and n.is_active_output]
    check(not output.inputs['Volume'].is_linked and not output.inputs['Displacement'].is_linked, 'Unexpected volume or displacement')
    mix_out = upstream(output.inputs['Surface'])
    mix = mix_out.node
    check(mix.type == 'MIX_SHADER', 'Unexpected fern closure')
    p, t = (upstream(mix.inputs[i]).node for i in (1, 2))
    factor = upstream(mix.inputs[0]).node
    check(p.type == 'BSDF_PRINCIPLED' and t.type == 'BSDF_TRANSLUCENT' and factor.type == 'MATH' and
          factor.operation == 'MULTIPLY' and not factor.inputs[1].is_linked and
          factor.inputs[1].default_value == .5, 'Changed fern lobe/factor')
    alpha = upstream(p.inputs['Alpha'])
    diffuse = upstream(p.inputs['Base Color'])
    normal = upstream(p.inputs['Normal'])
    check(alpha == upstream(factor.inputs[0]) and diffuse == upstream(t.inputs['Color']) and
          normal == upstream(t.inputs['Normal']), 'Fern lobes no longer share the audited inputs')
    check(normal.node.type == 'NORMAL_MAP' and normal.node.space == 'TANGENT' and
          normal.node.convention == 'OPENGL' and not normal.node.uv_map and
          not normal.node.inputs['Strength'].is_linked and normal.node.inputs['Strength'].default_value == 1,
          'Unexpected normal map basis or strength')
    for name in ('Metallic', 'Diffuse Roughness', 'Subsurface Weight', 'Anisotropic', 'Transmission Weight',
                 'Coat Weight', 'Sheen Weight', 'Thin Film Thickness'):
        check(not p.inputs[name].is_linked and p.inputs[name].default_value == 0, 'Unexpected Principled input ' + name)
    for name, expected in [('Specular IOR Level', .5), ('Specular Tint', (1, 1, 1, 1)),
                           ('Emission Color', (0, 0, 0, 1))]:
        socket = p.inputs[name]
        value = socket.default_value if isinstance(expected, float) else tuple(socket.default_value)
        check(not socket.is_linked and value == expected, 'Changed Principled input ' + name)
    check(not p.inputs['IOR'].is_linked and not p.inputs['Thin Wall'].is_linked and
          not p.inputs['Thin Wall'].default_value, 'Unexpected IOR / thin wall')
    sources = {}
    coordinates = None
    for role, socket, space in [('base', diffuse, 'sRGB'), ('alpha', alpha, 'Non-Color'),
                                ('normal', upstream(normal.node.inputs['Color']), 'Non-Color'),
                                ('roughness', upstream(p.inputs['Roughness']), 'Non-Color')]:
        node = socket.node
        check(node.type == 'TEX_IMAGE' and socket.name == 'Color' and node.projection == 'FLAT' and
              node.interpolation == 'Linear' and node.extension == 'REPEAT', 'Unmatched texture sampling for ' + role)
        coordinate = upstream(node.inputs['Vector'])
        check(coordinates is None or coordinate == coordinates, 'Texture UV domains differ')
        coordinates = coordinate
        image = node.image
        check(image and image.source == 'FILE' and not image.packed_file and
              image.colorspace_settings.name == space, 'Unmatched image source for ' + role)
        path = Path(bpy.path.abspath(image.filepath, library=image.library)).resolve(strict=True)
        with path.open('rb') as f:
            sha = hashlib.file_digest(f, 'sha256').hexdigest()
        sources[role] = {'path': str(path), 'sha256': sha, 'bytes': path.stat().st_size, 'color_space': space}
    mapping = coordinates.node
    while mapping.type == 'REROUTE':
        mapping = upstream(mapping.inputs[0]).node
    check(mapping.type == 'MAPPING' and mapping.vector_type == 'POINT', 'Unexpected UV mapping')
    for name, value in [('Location', (0, 0, 0)), ('Rotation', (0, 0, 0)), ('Scale', (1, 1, 1))]:
        check(not mapping.inputs[name].is_linked and tuple(mapping.inputs[name].default_value) == value,
              'Nonidentity UV mapping ' + name)
    uv = upstream(mapping.inputs['Vector'])
    check(uv.node.type == 'TEX_COORD' and uv.name == 'UV' and len(obj.data.uv_layers) == 1,
          'Expected one authored UV layer')
    normalization = normalize_uv(obj.data)
    obj.data.calc_loop_triangles()
    check(len(obj.data.loop_triangles) == report['triangles'], 'Geometry changed before export')
    path = root / 'geometry.gltf'
    check(not path.exists(), 'Refusing to overwrite export')
    bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLTF_SEPARATE', use_active_scene=True,
                             export_apply=False, export_materials='NONE', export_texcoords=True,
                             export_normals=True, export_tangents=True)
    receipt = {'schema': 'pine-fern-material-source-v1', 'object': report['object'], 'material': material.name,
               'triangles': report['triangles'], 'textures': sources, 'uv': normalization,
               'ior': p.inputs['IOR'].default_value, 'mix_multiplier': factor.inputs[1].default_value,
               'alpha_model': 'a*(1-0.5*a)+0.5*a (inferred closure opacity; validate against Cycles)',
               'double_sided': True, 'geometry': path.name, 'scope': 'audited isolated fern only'}
    (root / 'material-source.json').write_text(json.dumps(receipt, indent=2), encoding='utf8')


if __name__ == '__main__':
    main()
