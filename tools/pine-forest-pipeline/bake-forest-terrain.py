"""Bake only the source terrain shader displacement to its existing dense mesh.

The source surface shader remains intact for reference; the published geometry
has displaced positions and fresh geometric normals. No forest instances enter
the scene and no new atlas or triangle subdivision is introduced.
"""
import argparse
import importlib.util
import json
import sys
from pathlib import Path

import bpy
import numpy as np

spec = importlib.util.spec_from_file_location('bark_normal_pilot', Path(__file__).with_name('bark-normal-pilot.py'))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    with bpy.data.libraries.load(args.snapshot, link=False) as (_, destination):
        destination.scenes = ['PinePrototypeSnapshot']
    scene, = destination.scenes
    bpy.context.window.scene = scene
    obj, = [o for o in scene.objects if o.type == 'MESH']
    mesh = obj.data
    material = mesh.materials[0]
    helper.require(material.name == 'main_terrain', 'Unexpected terrain material')
    tree = material.node_tree
    output = tree.nodes['Material Output']
    displacement = helper.linked(output.inputs['Displacement'])
    scale = tree.nodes.new('ShaderNodeVectorMath')
    scale.operation = 'SCALE'
    scale.inputs['Scale'].default_value = .5
    tree.links.new(displacement, scale.inputs[0])
    bias = tree.nodes.new('ShaderNodeVectorMath')
    bias.operation = 'ADD'
    bias.inputs[1].default_value = (.5, .5, .5)
    tree.links.new(scale.outputs['Vector'], bias.inputs[0])
    emission = tree.nodes.new('ShaderNodeEmission')
    tree.links.new(bias.outputs['Vector'], emission.inputs['Color'])
    tree.links.new(emission.outputs[0], output.inputs['Surface'])
    helper.remove_displacement(material)
    helper.setup(scene, 2048, 1)
    image = bpy.data.images.new('TerrainDisplacementVector', width=2048, height=2048, float_buffer=True, alpha=False)
    image.colorspace_settings.name = 'Non-Color'
    target = tree.nodes.new('ShaderNodeTexImage')
    target.image = image
    tree.nodes.active = target
    bpy.context.view_layer.objects.active = obj
    for other in scene.objects:
        other.select_set(other == obj)
    scene.render.bake.use_selected_to_active = False
    scene.render.bake.margin = 0
    bpy.ops.object.bake(type='EMIT', uv_layer=mesh.uv_layers[0].name)
    image.file_format = 'OPEN_EXR'
    image.filepath_raw = str(out / 'terrain-displacement.exr')
    image.save()
    pixels = np.empty(2048 * 2048 * 4, dtype=np.float32)
    image.pixels.foreach_get(pixels)
    vectors = pixels.reshape((2048, 2048, 4))[:, :, :3] * 2 - 1
    positions = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
    mesh.vertices.foreach_get('co', positions)
    positions = positions.reshape((-1, 3))
    uv = np.empty(len(mesh.loops) * 2, dtype=np.float32)
    mesh.uv_layers[0].data.foreach_get('uv', uv)
    uv = uv.reshape((-1, 2))
    indices = np.empty(len(mesh.loops), dtype=np.int32)
    mesh.loops.foreach_get('vertex_index', indices)
    per_vertex_uv = np.zeros((len(mesh.vertices), 2), dtype=np.float32)
    per_vertex_uv[indices] = uv
    helper.require(np.max(np.abs(per_vertex_uv[indices] - uv)) < 1e-6, 'Terrain UV seam needs separate displacement sampling')
    # Sample texel centers with clamping: the terrain is finite, not a periodic
    # height field. Authored texture repetitions have already been evaluated.
    coords = np.clip(per_vertex_uv * 2048 - .5, 0, 2047)
    base = np.floor(coords).astype(np.int32)
    high = np.minimum(base + 1, 2047)
    fraction = coords - base
    u, v = fraction[:, 0:1], fraction[:, 1:2]
    samples = ((vectors[base[:, 1], base[:, 0]] * (1 - u) + vectors[base[:, 1], high[:, 0]] * u) * (1 - v) +
               (vectors[high[:, 1], base[:, 0]] * (1 - u) + vectors[high[:, 1], high[:, 0]] * u) * v)
    helper.require(np.isfinite(samples).all() and np.linalg.norm(samples, axis=1).max() < 1, 'Invalid terrain displacement extent')
    mesh.vertices.foreach_set('co', (positions + samples).astype(np.float32).reshape(-1))
    mesh.update()
    masks = []
    for name in ('path', 'river'):
        attribute = mesh.color_attributes[name]
        data = np.empty(len(attribute.data) * 4, dtype=np.float32)
        attribute.data.foreach_get('color', data)
        masks.append(data.reshape((-1, 4))[:, 0])
    aux = mesh.uv_layers.new(name='PineTerrainMasks')
    aux.data.foreach_set('uv', np.stack(masks, axis=1)[indices].reshape(-1))
    # Export exact slot identity through a plain source placeholder; numeric
    # material conversion is already stored separately in materials.gltf.json.
    material.name = '__PINE_SOURCE_main_terrain'
    placeholder = bpy.data.materials.new('main_terrain')
    mesh.materials[0] = placeholder
    path = out / 'geometry.gltf'
    bpy.ops.export_scene.gltf(filepath=str(path), export_format='GLTF_SEPARATE',
        use_active_scene=True, use_selection=True, export_apply=False, export_materials='EXPORT',
        export_texcoords=True, export_normals=True, export_tangents=True)
    gltf = json.loads(path.read_text(encoding='utf8'))
    triangles = sum(gltf['accessors'][p['indices']]['count'] // 3 for m in gltf['meshes'] for p in m['primitives'])
    helper.require(triangles == 2097152, 'Terrain topology changed')
    report = {'schema': 'pine-terrain-displacement-bake-v1', 'source_snapshot': args.snapshot,
        'source_snapshot_sha256': helper.digest(args.snapshot), 'triangles': triangles,
        'vertex_count': len(mesh.vertices), 'bake_resolution': 2048,
        'displacement_magnitude_q0_q50_q99_q100': np.quantile(np.linalg.norm(samples, axis=1), [0, .5, .99, 1]).tolist(),
        'displacement_xyz_min': samples.min(axis=0).tolist(), 'displacement_xyz_max': samples.max(axis=0).tolist(),
        'gltf': str(path), 'gltf_sha256': helper.digest(path),
        'profile': '2048 UV vector displacement bake bilinearly sampled on existing 1024 terrain grid; subgrid detail retained by material normals',
        'status': 'baked_geometry_visual_and_surface_contact_pending'}
    (out / 'terrain-bake.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    print('TERRAIN_DISPLACEMENT_DONE', json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
