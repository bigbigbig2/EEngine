"""Reuse a screened bake, render the new close crop, export one bark prototype.

Does not rebake, rerender prior views, or Cook any geometry/image products.
"""
import argparse
import importlib.util
import json
import math
import sys
from pathlib import Path
from urllib.parse import unquote

import bpy
import numpy as np

helper_spec = importlib.util.spec_from_file_location('bark_normal_pilot', Path(__file__).with_name('bark-normal-pilot.py'))
helper = importlib.util.module_from_spec(helper_spec)
helper_spec.loader.exec_module(helper)


def prune(material):
    tree = material.node_tree
    output = tree.nodes['Material Output']
    reachable = set()

    def visit(node):
        if node in reachable:
            return
        reachable.add(node)
        for socket in node.inputs:
            for link in socket.links:
                visit(link.from_node)

    visit(output)
    for node in list(tree.nodes):
        if node not in reachable:
            tree.nodes.remove(node)
    helper.require(not any(n.type in ('BUMP', 'DISPLACEMENT') for n in tree.nodes), 'Live height branch remains')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    parser.add_argument('--screen', required=True)
    parser.add_argument('--candidate', choices=['height-0_125', 'height-0_25'], required=True)
    parser.add_argument('--reuse-close', help='Read already completed close EXRs instead of rendering again')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out, screen = Path(args.out), Path(args.screen)
    evidence = json.loads((screen / 'comparison.json').read_text(encoding='utf8'))
    helper.require(helper.digest(args.snapshot) == evidence['snapshot_sha256'], 'Snapshot identity changed')
    bake, = [b for b in evidence['bakes'] if b['candidate'] == args.candidate]
    normal_path = screen / args.candidate / 'combined-normal.png'
    helper.require(helper.digest(normal_path) == bake['png_sha256'], 'Screened normal identity changed')
    with bpy.data.libraries.load(args.snapshot, link=False) as (_, destination):
        destination.scenes = ['PinePrototypeSnapshot']
    scene, = destination.scenes
    bpy.context.window.scene = scene
    obj = helper.isolate_bark(scene)
    source = obj.data.materials[0]
    source.node_tree.nodes['Normal Map'].uv_map = 'UVMap'
    image = bpy.data.images.load(str(normal_path), check_existing=False)
    image.colorspace_settings.name = 'Non-Color'
    candidate = helper.baked_material(source, image)
    prune(candidate)
    camera, sun = helper.setup(scene, 768, 96)
    anchor = obj.data.loop_triangles[evidence['cameras']['near']['anchor_triangle']]
    center = obj.matrix_world @ anchor.center
    direction = (obj.matrix_world.to_3x3() @ anchor.normal).normalized()
    camera.location = center + direction * 5
    camera.rotation_euler = (-direction).to_track_quat('-Z', 'Y').to_euler()
    camera.data.ortho_scale = .35
    side = camera.rotation_euler.to_matrix() @ helper.Vector((1, 0, 0))
    close_results = []
    baselines = {}
    for name, material in [('source', source), ('selected', candidate)]:
        obj.data.materials[0] = material
        folder = out / name
        folder.mkdir(exist_ok=False)
        for case, light in [('close-near', direction), ('close-grazing', (side + direction * .16).normalized())]:
            sun.rotation_euler = (-light).to_track_quat('-Z', 'Y').to_euler()
            if args.reuse_close:
                path = Path(args.reuse_close) / name / (case + '.exr')
                previous = bpy.data.images.load(str(path), check_existing=False)
                pixels = np.empty(768 * 768 * 4, dtype=np.float32)
                previous.pixels.foreach_get(pixels)
                bpy.data.images.remove(previous)
                pixels = pixels.reshape((768, 768, 4))
                seconds = None
            else:
                pixels, seconds = helper.capture(scene, folder / case, 768)
            if name == 'source':
                baselines[case] = pixels
            close_results.append({'material': name, 'case': case, 'seconds': seconds,
                                  **helper.metrics(pixels, baselines[case])})
    obj.data.materials[0] = candidate
    for other in scene.objects:
        other.select_set(other == obj)
    bpy.context.view_layer.objects.active = obj
    # The export contains just this audited component, including source normals,
    # UVs, winding and the official exporter's MikkTSpace tangent generation.
    path = out / 'bark-prototype.gltf'
    bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLTF_SEPARATE',
        use_selection=True, use_active_scene=True, export_apply=False, export_materials='EXPORT',
        export_texcoords=True, export_normals=True, export_tangents=True,
        export_image_format='AUTO', export_keep_originals=False)
    gltf = json.loads(path.read_text(encoding='utf8'))
    material, = gltf['materials']
    primitives = [p for mesh in gltf['meshes'] for p in mesh['primitives']]
    triangles = sum(gltf['accessors'][p['indices']]['count'] // 3 for p in primitives)
    helper.require(triangles == 23170, 'Bark export changed triangle count')
    helper.require(all(all(a in p['attributes'] for a in ['NORMAL', 'TANGENT', 'TEXCOORD_0']) for p in primitives), 'Lost shading attributes')
    pbr = material['pbrMetallicRoughness']
    helper.require(all(role in pbr for role in ['baseColorTexture', 'metallicRoughnessTexture']) and 'normalTexture' in material, 'Missing PBR textures')
    helper.require(material.get('alphaMode', 'OPAQUE') == 'OPAQUE', 'Unexpected alpha mode')
    principled = candidate.node_tree.nodes['Principled BSDF']
    ior = principled.inputs['IOR'].default_value
    level = principled.inputs['Specular IOR Level'].default_value
    extensions = material.setdefault('extensions', {})
    # Same admitted dielectric correction as normalize_materials.py.
    extensions['KHR_materials_ior'] = {'ior': ior}
    specular = extensions.get('KHR_materials_specular', {}).get('specularFactor', 1)
    helper.require(abs(specular - 2 * level) < 1e-7, 'Dielectric specular strength changed')
    gltf['extensionsUsed'] = sorted(set(gltf.get('extensionsUsed', [])) | set(extensions))
    path.write_text(json.dumps(gltf, indent=2) + '\n', encoding='utf8')
    images = []
    for descriptor in gltf['images']:
        dependency = (out / unquote(descriptor['uri'])).resolve(strict=True)
        helper.require(dependency.is_relative_to(out.resolve()), 'Image escapes export directory')
        images.append({'uri': descriptor['uri'], 'bytes': dependency.stat().st_size,
                       'sha256': helper.digest(dependency)})
    normal_index = gltf['textures'][material['normalTexture']['index']]['source']
    exported_normal = images[normal_index]
    helper.require(exported_normal['sha256'] == bake['png_sha256'], 'Exporter altered screened normal')
    helper.require(len(images) == 3, 'Unexpected texture dependencies')
    bpy.context.view_layer.update()
    bpy.data.libraries.write(str(out / 'selected-prototype.blend'), {scene}, path_remap='ABSOLUTE', compress=True)
    report = {'selected_candidate': args.candidate, 'screen': str(screen),
        'screen_sha256': helper.digest(screen / 'comparison.json'), 'normal': bake,
        'scope': 'pine01 pine_bark only; offline visual selection, not native GPU qualification',
        'close_crop_m': .35, 'size': 768, 'samples': 96, 'seed': 0,
        'close_images_reused_from': args.reuse_close,
        'close_results': close_results, 'triangles': triangles,
        'gltf_sha256': helper.digest(path), 'exported_material': material,
        'images': images, 'active_nodes': [n.bl_idname for n in candidate.node_tree.nodes],
        'normal_space': 'OpenGL tangent +X/+Y/+Z, Non-Color, strength 1',
        'runtime_height_texture': False, 'geometry_changed': False,
        'cost': {'source_height_bytes': Path(bpy.path.abspath(source.node_tree.nodes['Image Texture'].image.filepath)).stat().st_size,
                 'source_normal_bytes': Path(bpy.path.abspath(source.node_tree.nodes['Image Texture.003'].image.filepath)).stat().st_size,
                 'combined_png_bytes': normal_path.stat().st_size,
                 'bc5_2048_full_mip_bytes_before_pages': sum(max(1, math.ceil((2048 >> i) / 4)) ** 2 * 16 for i in range(12)),
                 'native_image_release_bytes': 'unknown', 'gpu_residency_bytes': 'unknown'}}
    (out / 'selection.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    print('BARK_SELECTION_EXPORTED', triangles, exported_normal['sha256'], flush=True)


if __name__ == '__main__':
    main()
