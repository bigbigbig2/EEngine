"""Bake reusable bark detail, then screen only the immutable pine01 bark prototype.

Calls Blender's existing Bump and tangent NORMAL baker. No Cycles closure/shadow
correction is ported. A measured, area-weighted UV metric calibrates the tile;
this deliberately approximates the varying physical scale of individual branches.
"""
import argparse
import hashlib
import importlib.util
import json
import math
import sys
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
pilot_spec = importlib.util.spec_from_file_location('material_prototype_pilot', Path(__file__).with_name('material-prototype-pilot.py'))
pilot = importlib.util.module_from_spec(pilot_spec)
pilot_spec.loader.exec_module(pilot)
capture, isolate_bark, linked = pilot.capture, pilot.isolate_bark, pilot.linked
metrics, require, setup = pilot.metrics, pilot.require, pilot.setup


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def quantiles(values, weights):
    order = np.argsort(values)
    accumulated = np.cumsum(weights[order])
    return [float(values[order[min(np.searchsorted(accumulated, q * accumulated[-1]), len(order) - 1)]])
            for q in (.1, .5, .9)]


def uv_metric(obj, mapping):
    mesh = obj.data
    mesh.calc_loop_triangles()
    uv = mesh.uv_layers[0]
    lengths, areas = [], []
    skipped = 0
    for triangle in mesh.loop_triangles:
        points = np.array([obj.matrix_world @ mesh.vertices[i].co for i in triangle.vertices])
        coords = np.array([uv.data[i].uv for i in triangle.loops]) * np.array(mapping[:2])
        matrix = np.stack((coords[1] - coords[0], coords[2] - coords[0]))
        if abs(np.linalg.det(matrix)) < 1e-12 or triangle.area < 1e-12:
            skipped += 1
            continue
        derivatives = np.linalg.solve(matrix, points[1:] - points[0])
        lengths.append(np.linalg.norm(derivatives, axis=1))
        areas.append(triangle.area)
    lengths, areas = np.array(lengths), np.array(areas)
    require(len(areas) > 0, 'No valid UV metric')
    u, v = quantiles(lengths[:, 0], areas), quantiles(lengths[:, 1], areas)
    return {'meters_per_texture_u_q10_q50_q90': u, 'meters_per_texture_v_q10_q50_q90': v,
            'valid_triangles': len(areas), 'degenerate_uv_triangles': skipped,
            'policy': 'area-weighted median; reusable tile approximates varying branch scale'}, (u[1], v[1])


def remove_displacement(material):
    tree = material.node_tree
    for link in list(tree.nodes['Material Output'].inputs['Displacement'].links):
        tree.links.remove(link)


def explicit_material(source, distance, strength):
    material = source.copy()
    material.name = 'BarkOfflineExplicitBump'
    remove_displacement(material)
    tree = material.node_tree
    bump = tree.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = strength
    bump.inputs['Distance'].default_value = distance
    tree.links.new(linked(tree.nodes['Displacement'].inputs['Height']), bump.inputs['Height'])
    tree.links.new(tree.nodes['Normal Map'].outputs['Normal'], bump.inputs['Normal'])
    tree.links.new(bump.outputs['Normal'], tree.nodes['Principled BSDF'].inputs['Normal'])
    return material


def tile_mesh(scene, dimensions):
    width, height = dimensions
    mesh = bpy.data.meshes.new('BarkCalibrationTile')
    mesh.from_pydata([(0, 0, 0), (width, 0, 0), (width, height, 0), (0, height, 0)], [], [(0, 1, 2, 3)])
    uv = mesh.uv_layers.new(name='UVMap')
    uv.data.foreach_set('uv', [0, 0, 1, 0, 1, 1, 0, 1])
    obj = bpy.data.objects.new('BarkCalibrationTile', mesh)
    scene.collection.objects.link(obj)
    return obj


def bake_tile(scene, source, obj, out, size, distance, strength, allow_signed_z=False):
    material = explicit_material(source, distance, strength)
    tree = material.node_tree
    uv = tree.nodes.new('ShaderNodeUVMap')
    uv.uv_map = 'UVMap'
    # Tile is in texture space. Runtime retains the source Mapping exactly once.
    for node in tree.nodes:
        if node.type == 'TEX_IMAGE' and node.image:
            tree.links.new(uv.outputs[0], node.inputs['Vector'])
    tree.nodes['Normal Map'].uv_map = 'UVMap'
    image = bpy.data.images.new('BarkCombinedNormal', width=size, height=size, alpha=False, float_buffer=True)
    image.colorspace_settings.name = 'Non-Color'
    target = tree.nodes.new('ShaderNodeTexImage')
    target.image = image
    tree.nodes.active = target
    obj.data.materials.clear()
    obj.data.materials.append(material)
    for other in scene.objects:
        other.select_set(other == obj)
    bpy.context.view_layer.objects.active = obj
    scene.render.bake.use_selected_to_active = False
    scene.render.bake.use_clear = True
    scene.render.bake.margin = 0
    scene.render.bake.normal_space = 'TANGENT'
    scene.render.bake.normal_r = 'POS_X'
    scene.render.bake.normal_g = 'POS_Y'
    scene.render.bake.normal_b = 'POS_Z'
    started = time.monotonic()
    bpy.ops.object.bake(type='NORMAL', uv_layer='UVMap')
    image.filepath_raw = str(out / 'combined-normal.exr')
    image.file_format = 'OPEN_EXR'
    image.save()
    # Save raw data, never through AgX/view exposure. Reload validates the actual file.
    image.filepath_raw = str(out / 'combined-normal.png')
    image.file_format = 'PNG'
    image.save()
    encoded = bpy.data.images.load(str(out / 'combined-normal.png'), check_existing=False)
    encoded.colorspace_settings.name = 'Non-Color'
    pixels = np.empty(size * size * 4, dtype=np.float32)
    encoded.pixels.foreach_get(pixels)
    normals = pixels.reshape((-1, 4))[:, :3] * 2 - 1
    require(np.isfinite(normals).all(), 'Non-finite combined normal')
    record = {'seconds': time.monotonic() - started, 'size': size,
        'height_distance_m': distance, 'height_strength': strength,
        'decoded_normal_length_q01_q50_q99': np.quantile(np.linalg.norm(normals, axis=1), [.01, .5, .99]).tolist(),
        'minimum_tangent_z': float(normals[:, 2].min()),
        'nonpositive_tangent_z_texels': int((normals[:, 2] <= 0).sum()),
        'png_bytes': (out / 'combined-normal.png').stat().st_size,
        'png_sha256': digest(out / 'combined-normal.png')}
    (out / 'bake.json').write_text(json.dumps(record, indent=2), encoding='utf8')
    if not allow_signed_z:
        require(record['nonpositive_tangent_z_texels'] == 0, 'Combined normal outside BC5 positive-Z hemisphere')
    return encoded, material, record


def baked_material(source, image, tile=False):
    material = source.copy()
    material.name = 'PineBarkCombinedNormal'
    remove_displacement(material)
    tree = material.node_tree
    # A truly simplified active graph: height and old normal textures are dead.
    normal = tree.nodes['Normal Map']
    texture = tree.nodes.new('ShaderNodeTexImage')
    texture.image = image
    texture.extension = 'REPEAT'
    if tile:
        uv = tree.nodes.new('ShaderNodeUVMap')
        uv.uv_map = 'UVMap'
        coordinates = uv.outputs[0]
    else:
        coordinates = tree.nodes['Mapping'].outputs[0]
    tree.links.new(coordinates, texture.inputs['Vector'])
    tree.links.new(texture.outputs['Color'], normal.inputs['Color'])
    normal.uv_map = 'UVMap'
    normal.inputs['Strength'].default_value = 1
    tree.links.new(normal.outputs[0], tree.nodes['Principled BSDF'].inputs['Normal'])
    return material


def normal_emission(material):
    material = material.copy()
    tree = material.node_tree
    normal = linked(tree.nodes['Principled BSDF'].inputs['Normal'])
    scale = tree.nodes.new('ShaderNodeVectorMath')
    scale.operation = 'SCALE'
    scale.inputs['Scale'].default_value = .5
    tree.links.new(normal, scale.inputs[0])
    add = tree.nodes.new('ShaderNodeVectorMath')
    add.operation = 'ADD'
    add.inputs[1].default_value = (.5, .5, .5)
    tree.links.new(scale.outputs['Vector'], add.inputs[0])
    emission = tree.nodes.new('ShaderNodeEmission')
    tree.links.new(add.outputs['Vector'], emission.inputs['Color'])
    tree.links.new(emission.outputs[0], tree.nodes['Material Output'].inputs['Surface'])
    return material


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    parser.add_argument('--size', type=int, default=768)
    parser.add_argument('--samples', type=int, default=96)
    parser.add_argument('--bake-size', type=int, default=2048)
    parser.add_argument('--height-fractions', default='.125,.25')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    with bpy.data.libraries.load(args.snapshot, link=False) as (_, destination):
        destination.scenes = ['PinePrototypeSnapshot']
    scene, = destination.scenes
    bpy.context.window.scene = scene
    obj = isolate_bark(scene)
    source = obj.data.materials[0]
    source.node_tree.nodes['Normal Map'].uv_map = 'UVMap'
    displacement = source.node_tree.nodes['Displacement']
    require(source.displacement_method == 'BUMP' and displacement.space == 'OBJECT', 'Unexpected source height profile')
    scale = list(source.node_tree.nodes['Mapping'].inputs['Scale'].default_value)
    require(all(v > 0 for v in scale), 'Mirrored mapping needs explicit tangent handling')
    metric, dimensions = uv_metric(obj, scale)
    report = {'source_snapshot': args.snapshot, 'snapshot_sha256': digest(args.snapshot),
        'triangles': len(obj.data.loop_triangles), 'mapping_scale': scale, 'metric': metric,
        'blender_revision': bpy.app.build_hash.decode(), 'size': args.size, 'samples': args.samples,
        'profile': 'Blender explicit Bump baked on measured reusable tile; moderate visual approximation',
        'scope': 'Cycles prototype only; no EEngine GPU or compressed texture qualification',
        'bakes': [], 'results': [], 'normal_checks': [], 'cameras': {},
        'source_textures': [{'path': bpy.path.abspath(n.image.filepath), 'sha256': digest(bpy.path.abspath(n.image.filepath))}
                            for n in source.node_tree.nodes if n.type == 'TEX_IMAGE' and n.image]}
    camera, sun = setup(scene, args.size, args.samples)
    tile = tile_mesh(scene, dimensions)
    obj.hide_render = True
    candidates = [('source', source)]
    source_distance = displacement.inputs['Scale'].default_value
    (out / 'comparison.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    for fraction in map(float, args.height_fractions.split(',')):
        require(0 < fraction <= 1, 'Height fraction out of range')
        name = 'height-' + str(fraction).replace('.', '_')
        folder = out / name
        folder.mkdir(exist_ok=False)
        image, live, record = bake_tile(scene, source, tile, folder, args.bake_size, source_distance, fraction)
        report['bakes'].append({'candidate': name, **record})
        candidates.append((name, baked_material(source, image)))
        # Direction/UV/handedness check independent of source Cycles shadow correction.
        camera.location = Vector((dimensions[0] * .5, dimensions[1] * .5, max(dimensions)))
        camera.rotation_euler = (0, 0, 0)
        camera.data.type = 'ORTHO'
        camera.data.ortho_scale = min(dimensions) * .85
        baseline = None
        for label, material in [('live', live), ('baked', baked_material(source, image, tile=True))]:
            tile.data.materials[0] = normal_emission(material)
            pixels, _ = capture(scene, folder / ('normal-' + label), args.size)
            normals = pixels[8:-8, 8:-8, :3].reshape((-1, 3)) * 2 - 1
            normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
            if baseline is None:
                baseline = normals
            else:
                angles = np.degrees(np.arccos(np.clip((normals * baseline).sum(axis=1), -1, 1)))
                check = {'candidate': name, 'degrees_q50_q95_q99': np.quantile(angles, [.5, .95, .99]).tolist(),
                         'over_90_degrees': int((angles > 90).sum()), 'pixels': len(angles)}
                report['normal_checks'].append(check)
                require(check['over_90_degrees'] == 0, 'Normal bake direction check failed')
        (out / 'comparison.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    tile.hide_render = True
    obj.hide_render = False
    # Camera at the lower, thick branches, rather than the old arbitrary largest
    # triangle. Save the exact matrices to make the visual decision reproducible.
    triangles = obj.data.loop_triangles
    lower = [t for t in triangles if 3 < t.center.z < 7]
    anchor = max(lower, key=lambda t: t.area)
    center = obj.matrix_world @ anchor.center
    direction = (obj.matrix_world.to_3x3() @ anchor.normal).normalized()
    frame_scale = 1.0
    camera.location = center + direction * 5
    camera.rotation_euler = (-direction).to_track_quat('-Z', 'Y').to_euler()
    camera.data.ortho_scale = frame_scale
    side = camera.rotation_euler.to_matrix() @ Vector((1, 0, 0))
    up = camera.rotation_euler.to_matrix() @ Vector((0, 1, 0))
    bpy.ops.mesh.primitive_plane_add(size=2, location=center - direction * .35)
    receiver = bpy.context.object
    receiver.name = 'BarkShadowReceiver'
    receiver.rotation_euler = direction.to_track_quat('Z', 'Y').to_euler()
    receiver.data.materials.append(bpy.data.materials.new('BarkReceiver'))
    receiver.data.materials[0].diffuse_color = (.5, .5, .5, 1)
    baselines = {}
    receiver_flat = None
    for name, material in candidates:
        obj.data.materials[0] = material
        folder = out / name
        folder.mkdir(exist_ok=True)
        for case in ['near', 'grazing', 'shadow']:
            receiver.hide_render = case != 'shadow'
            light_direction = direction
            if case == 'grazing':
                light_direction = (side + direction * .16).normalized()
            elif case == 'shadow':
                light_direction = (direction + side * .5 + up * .2).normalized()
            sun.rotation_euler = (-light_direction).to_track_quat('-Z', 'Y').to_euler()
            bpy.context.view_layer.update()
            report['cameras'][case] = {'camera_matrix': [list(r) for r in camera.matrix_world],
                'light_direction': list(light_direction), 'ortho_scale': frame_scale, 'anchor_triangle': anchor.index}
            pixels, seconds = capture(scene, folder / case, args.size)
            if name == 'source':
                baselines[case] = pixels
            row = {'candidate': name, 'case': case, 'seconds': seconds, **metrics(pixels, baselines[case])}
            if case == 'shadow':
                if receiver_flat is None:
                    obj.hide_render = True
                    receiver_flat, _ = capture(scene, out / 'receiver-unoccluded', args.size)
                    obj.hide_render = False
                mask = baselines['near'][:, :, 3] < .001
                weights = np.array([.2126, .7152, .0722])
                flat = receiver_flat[:, :, :3] @ weights
                reference = np.maximum(0, flat - baselines[case][:, :, :3] @ weights)
                got = np.maximum(0, flat - pixels[:, :, :3] @ weights)
                a, b = (got > flat * .02) & mask, (reference > flat * .02) & mask
                row['receiver_shadow_pixels'] = int(b.sum())
                row['receiver_shadow_iou'] = float((a & b).sum() / max(int((a | b).sum()), 1))
                row['receiver_shadow_relative_l1'] = float(np.abs(got - reference)[mask].sum() / max(float(reference[mask].sum()), 1e-12))
            report['results'].append(row)
            require(row['finite'], 'Non-finite radiance')
            print('BARK_CASE_DONE', json.dumps(row), flush=True)
            (out / 'comparison.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    # Last candidate is only a preview, not an automatic quality selection.
    receiver.hide_render = True
    bpy.data.objects.remove(tile, do_unlink=True)
    bpy.data.libraries.write(str(out / 'candidates.blend'), {scene}, path_remap='ABSOLUTE', compress=True)


if __name__ == '__main__':
    main()
