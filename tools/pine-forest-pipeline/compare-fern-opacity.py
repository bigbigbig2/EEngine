"""Screen fern opacity independently of EEngine lighting/BC codecs.

Original renders its intact Cycles shader. Candidate closures cover only the
published alpha rule: fixed threshold or its expected stochastic opacity.
"""
import argparse
import json
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector


def run():
    p = argparse.ArgumentParser()
    p.add_argument('--out', required=True)
    p.add_argument('--snapshot', required=True)
    p.add_argument('--candidate-directory', required=True)
    args = p.parse_args(sys.argv[sys.argv.index('--') + 1:])
    root = Path(args.out)
    with bpy.data.libraries.load(args.snapshot, link=False) as (source, destination):
        destination.scenes = ['PinePrototypeSnapshot']
    scene, = destination.scenes
    bpy.context.window.scene = scene
    obj, = [o for o in scene.objects if o.type == 'MESH']
    original, = obj.data.materials
    if original.name != 'fern_02':
        raise RuntimeError('Wrong source shader for opacity experiment')
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 128
    scene.cycles.seed = 0
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.render.resolution_x = scene.render.resolution_y = 384
    scene.render.resolution_percentage = 100
    scene.render.use_compositing = False
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.render.image_settings.color_depth = '16'
    bounds = np.array([list(obj.matrix_world @ Vector(c)) for c in obj.bound_box])
    lo, hi = bounds.min(axis=0), bounds.max(axis=0)
    center = Vector((lo + hi) * .5)
    radius = float(np.linalg.norm(hi - lo) * .5) * 1.1
    camera = bpy.data.objects.new('OpacityComparisonCamera', bpy.data.cameras.new('OpacityComparisonCamera'))
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = radius * 2
    camera.data.clip_start = .001
    scene.collection.objects.link(camera)
    scene.camera = camera
    source = {}
    results = {}
    for name, image_name in [('source', None), ('fixed-mask', 'base-mask.png'), ('mean-opacity', 'base-opacity.png')]:
        if image_name:
            image = bpy.data.images.load(str(Path(args.candidate_directory) / 'images' / image_name), check_existing=False)
            image.alpha_mode = 'STRAIGHT'
            material = bpy.data.materials.new(name)
            material.use_nodes = True
            tree = material.node_tree
            tree.nodes.clear()
            texture = tree.nodes.new('ShaderNodeTexImage')
            texture.image = image
            texture.extension = 'REPEAT'
            uv = tree.nodes.new('ShaderNodeUVMap')
            uv.uv_map = obj.data.uv_layers[0].name
            tree.links.new(uv.outputs['UV'], texture.inputs['Vector'])
            alpha = texture.outputs['Alpha']
            if name == 'fixed-mask':
                threshold = tree.nodes.new('ShaderNodeMath')
                threshold.operation = 'LESS_THAN'
                threshold.inputs[1].default_value = .5
                tree.links.new(alpha, threshold.inputs[0])
                invert = tree.nodes.new('ShaderNodeMath')
                invert.operation = 'SUBTRACT'
                invert.inputs[0].default_value = 1
                tree.links.new(threshold.outputs[0], invert.inputs[1])
                alpha = invert.outputs[0]
            mix = tree.nodes.new('ShaderNodeMixShader')
            tree.links.new(alpha, mix.inputs[0])
            tree.links.new(tree.nodes.new('ShaderNodeBsdfTransparent').outputs[0], mix.inputs[1])
            tree.links.new(tree.nodes.new('ShaderNodeEmission').outputs[0], mix.inputs[2])
            tree.links.new(mix.outputs[0], tree.nodes.new('ShaderNodeOutputMaterial').inputs['Surface'])
            obj.data.materials[0] = material
        directory = root / name
        directory.mkdir()
        views = []
        for view in range(8):
            theta = view * math.pi / 4
            direction = Vector((math.cos(theta), math.sin(theta), .65)).normalized()
            camera.location = center + direction * (4 * radius)
            camera.rotation_euler = (center - camera.location).to_track_quat('-Z', 'Y').to_euler()
            scene.render.filepath = str(directory / f'view-{view}.png')
            bpy.ops.render.render(write_still=True, scene=scene.name)
            image = bpy.data.images.load(scene.render.filepath, check_existing=False)
            pixels = np.empty(384 * 384 * 4, dtype=np.float32)
            image.pixels.foreach_get(pixels)
            alpha = pixels[3::4].copy()
            bpy.data.images.remove(image)
            if name == 'source':
                source[view] = alpha
            ref = source[view]
            a, b = alpha >= .5, ref >= .5
            union = np.count_nonzero(a | b)
            iou = np.count_nonzero(a & b) / union
            signed_coverage = float((alpha.sum() - ref.sum()) / ref.sum())
            views.append({'view': view, 'path': scene.render.filepath, 'silhouette_iou': iou,
                          'coverage_relative_error': signed_coverage,
                          'alpha_mae_on_union': float(np.abs(alpha - ref)[(alpha > 0) | (ref > 0)].mean()),
                          'screen_pass': iou >= .99 and abs(signed_coverage) <= .02})
        results[name] = views
    (root / 'opacity.json').write_text(json.dumps({'schema': 'pine-fern-opacity-screen-v1',
        'scope': 'Cycles film alpha before EEngine codecs; expected mean opacity, not the native spatial hash pattern',
        'size': 384, 'samples': 128, 'seed': 0, 'views': results}, indent=2), encoding='utf8')


if __name__ == '__main__':
    run()
