"""Bounded bark/needle conversion experiments on immutable Render snapshots.

Source shaders are rendered first. Every approximation is separately named;
failure never promotes it to the forest material specification.
"""
import argparse
import hashlib
import json
import math
import sys
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from geometry_candidates import normalize_uv


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def linked(socket):
    require(len(socket.links) == 1, 'Expected one input link: ' + socket.name)
    return socket.links[0].from_socket


def isolate_bark(scene):
    source, = [o for o in scene.objects if o.type == 'MESH' and
               any(m and m.name == 'pine_bark' for m in o.data.materials)]
    normalize_uv(source.data)
    slot = next(i for i, m in enumerate(source.data.materials) if m and m.name == 'pine_bark')
    faces = [p for p in source.data.polygons if p.material_index == slot]
    mesh = bpy.data.meshes.new('AuditedBarkFaces')
    mesh.from_pydata([v.co for v in source.data.vertices], [], [list(p.vertices) for p in faces])
    uv = mesh.uv_layers.new(name='UVMap')
    source_uv = source.data.uv_layers[0]
    corners = [i for p in faces for i in p.loop_indices]
    uv.data.foreach_set('uv', [v for i in corners for v in source_uv.data[i].uv])
    for poly, source_poly in zip(mesh.polygons, faces):
        poly.use_smooth = source_poly.use_smooth
    mesh.normals_split_custom_set([source.data.corner_normals[i].vector for i in corners])
    mesh.materials.append(bpy.data.materials['pine_bark'])
    obj = bpy.data.objects.new('pine01-bark-only', mesh)
    obj.matrix_world = source.matrix_world.copy()
    scene.collection.objects.link(obj)
    for other in list(scene.objects):
        if other != obj:
            bpy.data.objects.remove(other, do_unlink=True)
    mesh.calc_loop_triangles()
    require(len(mesh.loop_triangles) == 23170, 'Source bark triangle count changed')
    return obj


def setup(scene, size, samples):
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = samples
    scene.cycles.seed = 0
    scene.cycles.use_denoising = False
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.transparent_max_bounces = 32
    scene.render.resolution_x = scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.use_compositing = False
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.render.image_settings.color_depth = '16'
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.look = 'AgX - Medium High Contrast'
    scene.view_settings.exposure = 2
    scene.view_settings.gamma = 1
    scene.world = bpy.data.worlds.new('PilotWorld')
    scene.world.use_nodes = True
    scene.world.node_tree.nodes['Background'].inputs['Color'].default_value = (.2, .2, .2, 1)
    scene.world.node_tree.nodes['Background'].inputs['Strength'].default_value = .03
    camera = bpy.data.objects.new('PilotCamera', bpy.data.cameras.new('PilotCamera'))
    camera.data.type = 'ORTHO'
    camera.data.clip_start = .001
    camera.data.clip_end = 200
    scene.collection.objects.link(camera)
    scene.camera = camera
    light = bpy.data.objects.new('PilotSun', bpy.data.lights.new('PilotSun', 'SUN'))
    light.data.energy = 3
    light.data.angle = math.radians(.53)
    scene.collection.objects.link(light)
    return camera, light


def capture(scene, root, size):
    scene.render.filepath = str(root.with_suffix('.png'))
    started = time.monotonic()
    bpy.ops.render.render(write_still=True, scene=scene.name)
    # EXR retains scene-linear radiance and film alpha; PNG is for visual review.
    scene.render.image_settings.file_format = 'OPEN_EXR'
    scene.render.image_settings.color_depth = '32'
    bpy.data.images['Render Result'].save_render(str(root.with_suffix('.exr')), scene=scene)
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_depth = '16'
    image = bpy.data.images.load(str(root.with_suffix('.exr')), check_existing=False)
    pixels = np.empty(size * size * 4, dtype=np.float32)
    image.pixels.foreach_get(pixels)
    bpy.data.images.remove(image)
    return pixels.reshape((size, size, 4)), time.monotonic() - started


def metrics(got, source):
    a, b = got[:, :, 3], source[:, :, 3]
    union = (a >= .5) | (b >= .5)
    support = (a > .001) | (b > .001)
    delta = np.abs(got[:, :, :3] - source[:, :, :3])
    denom = float(np.abs(source[:, :, :3][support]).sum())
    return {'linear_rgb_mae_support': float(delta[support].mean()) if support.any() else 0,
            'linear_rgb_relative_l1': float(delta[support].sum() / max(denom, 1e-12)),
            'alpha_mae': float(np.abs(a - b).mean()),
            'coverage_relative_error': float((a.sum() - b.sum()) / max(float(b.sum()), 1e-12)),
            'silhouette_iou': float(((a >= .5) & (b >= .5)).sum() / max(int(union.sum()), 1)),
            'finite': bool(np.isfinite(got).all())}


def needle_candidates(material):
    tree = material.node_tree
    p = tree.nodes['Principled BSDF']
    add = linked(tree.nodes['Material Output'].inputs['Surface']).node
    require(add.type == 'ADD_SHADER' and linked(add.inputs[0]).node == p, 'Changed additive source')
    mix = linked(add.inputs[1]).node
    require(mix.type == 'MIX_SHADER' and not mix.inputs[1].is_linked and
            mix.inputs[0].default_value == .5, 'Changed translucent mix')
    t = linked(mix.inputs[2]).node
    tint = linked(t.inputs['Color']).node
    require(tint.type == 'MIX' and tint.blend_type == 'MULTIPLY' and tint.clamp_factor and
            not tint.clamp_result and tuple(tint.inputs[7].default_value) == (0, 0, 0, 1), 'Changed tint')
    inverse = linked(tint.inputs[0]).node
    require(inverse.type == 'INVERT' and inverse.inputs[0].default_value == 1, 'Changed invert')
    multiply = linked(inverse.inputs[1]).node
    require(multiply.type == 'MATH' and multiply.operation == 'MULTIPLY' and
            abs(multiply.inputs[1].default_value - .8) < 1e-7 and not multiply.use_clamp, 'Changed mask factor')
    require(linked(tint.inputs[6]) == linked(p.inputs['Base Color']), 'Changed tint base')
    require(linked(t.inputs['Normal']) == linked(p.inputs['Normal']), 'Different normal lobes')
    candidates = [('source', material)]
    # Exact contraction: P(alpha) + Translucent(0.4 * mask * diffuse).
    for name in ('contracted-additive', 'coverage-gated', 'coverage-compensated'):
        candidate = material.copy()
        candidate.name = name
        nodes, links = candidate.node_tree.nodes, candidate.node_tree.links
        p = nodes['Principled BSDF']
        mask = linked(nodes['Math'].inputs[0])
        diffuse = linked(p.inputs['Base Color'])
        factor = nodes.new('ShaderNodeMath')
        factor.operation = 'MULTIPLY'
        factor.inputs[1].default_value = .4
        links.new(mask, factor.inputs[0])
        scale_output = factor.outputs[0]
        if name == 'coverage-compensated':
            denominator = nodes.new('ShaderNodeMath')
            denominator.operation = 'MAXIMUM'
            denominator.inputs[1].default_value = 1 / 255
            links.new(linked(p.inputs['Alpha']), denominator.inputs[0])
            quotient = nodes.new('ShaderNodeMath')
            quotient.operation = 'DIVIDE'
            links.new(scale_output, quotient.inputs[0])
            links.new(denominator.outputs[0], quotient.inputs[1])
            bound = nodes.new('ShaderNodeClamp')
            links.new(quotient.outputs[0], bound.inputs[0])
            scale_output = bound.outputs[0]
        color = nodes.new('ShaderNodeVectorMath')
        color.operation = 'SCALE'
        links.new(diffuse, color.inputs[0])
        links.new(scale_output, color.inputs['Scale'])
        links.new(color.outputs[0], nodes['Translucent BSDF'].inputs['Color'])
        if name == 'contracted-additive':
            links.new(nodes['Translucent BSDF'].outputs[0], nodes['Add Shader'].inputs[1])
        else:
            # Candidate for a conventional alpha-covered thin material. Keep
            # reflection intact, but gate the independent additive lobe by alpha.
            alpha = linked(p.inputs['Alpha'])
            gated = nodes.new('ShaderNodeMixShader')
            links.new(alpha, gated.inputs[0])
            links.new(nodes['Translucent BSDF'].outputs[0], gated.inputs[2])
            links.new(gated.outputs[0], nodes['Add Shader'].inputs[1])
        candidates.append((name, candidate))
    return candidates


def bark_candidates(obj, scene, out, bake_size):
    material = obj.data.materials[0]
    require(material.displacement_method == 'BUMP', 'Real displacement requires another profile')
    candidates = [('source', material)]
    control = material.copy()
    control.name = 'source-no-bump-correction'
    control.cycles.use_bump_map_correction = False
    candidates.append(('source-no-bump-correction', control))
    control = material.copy()
    control.name = 'normal-only-control'
    for link in list(control.node_tree.nodes['Material Output'].inputs['Displacement'].links):
        control.node_tree.links.remove(link)
    candidates.append(('normal-only-control', control))
    candidate = material.copy()
    candidate.name = 'explicit-bump-after-normal'
    tree = candidate.node_tree
    displacement = tree.nodes['Displacement']
    require(displacement.space == 'OBJECT', 'Changed displacement basis')
    bump = tree.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 1
    bump.inputs['Distance'].default_value = displacement.inputs['Scale'].default_value
    tree.links.new(linked(displacement.inputs['Height']), bump.inputs['Height'])
    tree.links.new(tree.nodes['Normal Map'].outputs['Normal'], bump.inputs['Normal'])
    tree.links.new(bump.outputs['Normal'], tree.nodes['Principled BSDF'].inputs['Normal'])
    for link in list(tree.nodes['Material Output'].inputs['Displacement'].links):
        tree.links.remove(link)
    candidates.append(('explicit-bump-after-normal', candidate))
    # Bake the source final normal through Cycles onto a separate, nonoverlapping
    # tangent UV atlas. Source color/roughness retain the authored UVMap.
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    obj.data.uv_layers[0].active_render = True
    material.node_tree.nodes['Normal Map'].uv_map = obj.data.uv_layers[0].name
    atlas = obj.data.uv_layers.new(name='BarkNormalAtlas')
    atlas_name = atlas.name
    obj.data.uv_layers.active = atlas
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=.01)
    bpy.ops.object.mode_set(mode='OBJECT')
    # Edit-mode UV operations can invalidate RNA layer references.
    print('BARK_UV_LAYERS', [(u.name, u.active_render) for u in obj.data.uv_layers], flush=True)
    image = bpy.data.images.new('BarkFinalNormal', width=bake_size, height=bake_size, alpha=False, float_buffer=True)
    image.colorspace_settings.name = 'Non-Color'
    target = material.node_tree.nodes.new('ShaderNodeTexImage')
    target.image = image
    material.node_tree.nodes.active = target
    scene.render.bake.use_selected_to_active = False
    scene.render.bake.use_clear = True
    scene.render.bake.margin = 16
    scene.render.bake.normal_space = 'TANGENT'
    scene.render.bake.normal_r = 'POS_X'
    scene.render.bake.normal_g = 'POS_Y'
    scene.render.bake.normal_b = 'POS_Z'
    started = time.monotonic()
    bpy.ops.object.bake(type='NORMAL', uv_layer=atlas_name)
    image.filepath_raw = str(out / 'bark-final-normal.exr')
    image.file_format = 'OPEN_EXR'
    image.save()
    bake_seconds = time.monotonic() - started
    candidate = material.copy()
    candidate.name = 'baked-source-final-normal'
    tree = candidate.node_tree
    for link in list(tree.nodes['Material Output'].inputs['Displacement'].links):
        tree.links.remove(link)
    texture = tree.nodes.new('ShaderNodeTexImage')
    texture.image = image
    uv = tree.nodes.new('ShaderNodeUVMap')
    uv.uv_map = atlas_name
    tree.links.new(uv.outputs[0], texture.inputs['Vector'])
    normal = tree.nodes.new('ShaderNodeNormalMap')
    normal.uv_map = atlas_name
    normal.space = 'TANGENT'
    tree.links.new(texture.outputs['Color'], normal.inputs['Color'])
    tree.links.new(normal.outputs[0], tree.nodes['Principled BSDF'].inputs['Normal'])
    candidates.append(('baked-source-final-normal', candidate))
    return candidates, {'size': bake_size, 'seconds': bake_seconds, 'atlas': atlas_name,
                        'uv_layers': [{'name': u.name, 'active_render': u.active_render} for u in obj.data.uv_layers],
                        'source_height_scale': displacement.inputs['Scale'].default_value,
                        'source_midlevel': displacement.inputs['Midlevel'].default_value,
                        'profile': 'Cycles NORMAL bake of source BUMP output; visual test decides acceptance'}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--snapshot', required=True)
    parser.add_argument('--kind', choices=['bark', 'needle'], required=True)
    parser.add_argument('--size', type=int, default=512)
    parser.add_argument('--samples', type=int, default=64)
    parser.add_argument('--bake-size', type=int, default=2048)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    with bpy.data.libraries.load(args.snapshot, link=False) as (source, destination):
        destination.scenes = ['PinePrototypeSnapshot']
    scene, = destination.scenes
    bpy.context.window.scene = scene
    if args.kind == 'bark':
        obj = isolate_bark(scene)
    else:
        obj, = [o for o in scene.objects if o.type == 'MESH']
        normalize_uv(obj.data)
        require(obj.data.materials[0].name == 'pine_twig', 'Wrong needle prototype')
    camera, light = setup(scene, args.size, args.samples)
    mesh = obj.data
    mesh.calc_loop_triangles()
    points = np.array([list(obj.matrix_world @ v.co) for v in mesh.vertices])
    used = sorted({i for p in mesh.polygons for i in p.vertices})
    points = points[used]
    center = Vector((points.min(axis=0) + points.max(axis=0)) * .5)
    radius = float(np.linalg.norm(points.max(axis=0) - points.min(axis=0)) * .5)
    eigenvalues, axes = np.linalg.eigh(np.cov(points.T))
    direction = Vector(axes[:, 0]).normalized()
    if args.kind == 'bark':
        triangle = max(mesh.loop_triangles, key=lambda t: t.area)
        center = obj.matrix_world @ triangle.center
        direction = (obj.matrix_world.to_3x3() @ triangle.normal).normalized()
        scale = 1.2
        candidates, bake = bark_candidates(obj, scene, out, args.bake_size)
        cases = ['near', 'grazing', 'backlit', 'shadow']
    else:
        scale = radius * 2.1
        candidates = needle_candidates(obj.data.materials[0])
        bake = None
        cases = ['near', 'backlit', 'back-face', 'grazing', 'shadow']
    # One opaque receiver behind the prototype; hidden outside the shadow case.
    bpy.ops.mesh.primitive_plane_add(size=scale * 2, location=center - direction * scale * .3)
    receiver = bpy.context.object
    receiver.name = 'ShadowReceiver'
    receiver.rotation_euler = direction.to_track_quat('Z', 'Y').to_euler()
    receiver.data.materials.append(bpy.data.materials.new('Receiver'))
    receiver.data.materials[0].diffuse_color = (.5, .5, .5, 1)
    baseline, results = {}, []
    unoccluded_receiver = None
    cameras = {}
    for name, material in candidates:
        obj.data.materials[0] = material
        folder = out / name
        folder.mkdir(exist_ok=False)
        for case in cases:
            receiver.hide_render = case != 'shadow'
            viewing_direction = -direction if case == 'back-face' else direction
            camera.location = center + viewing_direction * max(radius * 3, 3)
            camera.rotation_euler = (-viewing_direction).to_track_quat('-Z', 'Y').to_euler()
            camera.data.ortho_scale = scale
            up = camera.rotation_euler.to_matrix() @ Vector((0, 1, 0))
            side = camera.rotation_euler.to_matrix() @ Vector((1, 0, 0))
            light_direction = direction
            if case == 'grazing':
                light_direction = (side + direction * .12).normalized()
            elif case == 'backlit':
                light_direction = (-direction + side * .2).normalized()
            elif case == 'shadow':
                light_direction = (direction + side * .35 + up * .2).normalized()
            light.rotation_euler = (-light_direction).to_track_quat('-Z', 'Y').to_euler()
            cameras[case] = {'camera_matrix': [list(r) for r in camera.matrix_world],
                             'light_direction': list(light_direction), 'ortho_scale': scale}
            pixels, seconds = capture(scene, folder / case, args.size)
            if name == 'source':
                baseline[case] = pixels
            row = {'candidate': name, 'case': case, 'seconds': seconds, **metrics(pixels, baseline[case])}
            if case == 'shadow':
                if unoccluded_receiver is None:
                    obj.hide_render = True
                    unoccluded_receiver, _ = capture(scene, out / 'receiver-unoccluded', args.size)
                    obj.hide_render = False
                # Exclude the prototype itself: whole-image MAE would dilute
                # shadow changes in the large, unchanged receiver background.
                receiver_pixels = baseline['near'][:, :, 3] < .001
                luminance = np.array([.2126, .7152, .0722], dtype=np.float32)
                flat = unoccluded_receiver[:, :, :3] @ luminance
                source_shadow = np.maximum(0, flat - baseline['shadow'][:, :, :3] @ luminance)
                candidate_shadow = np.maximum(0, flat - pixels[:, :, :3] @ luminance)
                a = (candidate_shadow > flat * .02) & receiver_pixels
                b = (source_shadow > flat * .02) & receiver_pixels
                union = a | b
                row['receiver_shadow_iou'] = float((a & b).sum() / max(int(union.sum()), 1))
                row['receiver_shadow_relative_l1'] = float(np.abs(candidate_shadow - source_shadow)[receiver_pixels].sum() /
                    max(float(source_shadow[receiver_pixels].sum()), 1e-12))
                row['receiver_shadow_pixels'] = int(b.sum())
            results.append(row)
            print('MATERIAL_CASE_DONE', json.dumps(row), flush=True)
            (out / 'comparison.json').write_text(json.dumps({'kind': args.kind, 'triangles': len(mesh.loop_triangles),
                'source_snapshot': args.snapshot, 'source_sha256': hashlib.file_digest(Path(args.snapshot).open('rb'), 'sha256').hexdigest(),
                'size': args.size, 'samples': args.samples, 'seed': 0, 'sun_energy': light.data.energy,
                'world_strength': .03, 'exposure': 2, 'bake': bake, 'cameras': cameras,
                'scope': 'isolated real prototype Cycles conversion screen; no EEngine qualification',
                'results': results}, indent=2), encoding='utf8')
    receiver.hide_render = True
    obj.data.materials[0] = candidates[-1][1]
    bpy.context.view_layer.objects.active = obj
    for other in scene.objects:
        other.select_set(other == obj)
    bpy.data.libraries.write(str(out / 'candidate.blend'), {scene}, path_remap='ABSOLUTE', compress=True)


if __name__ == '__main__':
    main()
