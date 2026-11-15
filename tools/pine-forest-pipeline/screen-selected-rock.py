"""Close the selected 50% rock's shaded/receiver screen without a forest Cook."""
import argparse
import importlib.util
import json
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

spec = importlib.util.spec_from_file_location('pilot', Path(__file__).with_name('material-prototype-pilot.py'))
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--source', required=True)
    parser.add_argument('--candidate', required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    baselines, results = {}, []
    for label, path in [('source', args.source), ('candidate', args.candidate)]:
        with bpy.data.libraries.load(path, link=False) as (available, loaded):
            loaded.scenes = available.scenes
        scene, = loaded.scenes
        bpy.context.window.scene = scene
        obj, = [o for o in scene.objects if o.type == 'MESH']
        camera, sun = pilot.setup(scene, 512, 64)
        camera.location = (.7, -.85, .45)
        camera.rotation_euler = (-camera.location).to_track_quat('-Z', 'Y').to_euler()
        camera.data.ortho_scale = .7
        bpy.ops.mesh.primitive_plane_add(size=3, location=(0, 0, -.218))
        receiver = bpy.context.object
        material = bpy.data.materials.new('IndependentReceiver')
        material.diffuse_color = (.5, .5, .5, 1)
        receiver.data.materials.append(material)
        folder = out / label
        folder.mkdir()
        for case, direction in [('near', (.5, -.7, 1)), ('grazing', (1, -.2, .15)), ('shadow', (.6, -.5, 1))]:
            receiver.hide_render = case != 'shadow'
            sun.rotation_euler = (-Vector(direction)).to_track_quat('-Z', 'Y').to_euler()
            pixels, seconds = pilot.capture(scene, folder / case, 512)
            if label == 'source':
                baselines[case] = pixels
            row = {'label': label, 'case': case, 'seconds': seconds, **pilot.metrics(pixels, baselines[case])}
            if case == 'shadow':
                receiver.hide_render = True
                silhouette, _ = pilot.capture(scene, folder / 'caster', 512)
                receiver.hide_render = False
                obj.hide_render = True
                flat, _ = pilot.capture(scene, folder / 'unoccluded', 512)
                obj.hide_render = False
                luminance = np.array([.2126, .7152, .0722])
                mask = (flat[:, :, 3] > .99) & (silhouette[:, :, 3] < .001)
                shadow = np.maximum(0, (flat[:, :, :3] - pixels[:, :, :3]) @ luminance)
                if label == 'source':
                    baselines['receiver'] = (shadow, mask, flat[:, :, :3] @ luminance)
                reference, reference_mask, illumination = baselines['receiver']
                mask &= reference_mask
                a, b = (shadow > illumination * .02) & mask, (reference > illumination * .02) & mask
                row['receiver_shadow_iou'] = float((a & b).sum() / max(1, (a | b).sum()))
                row['receiver_shadow_relative_l1'] = float(np.abs(shadow - reference)[mask].sum() / max(1e-12, reference[mask].sum()))
            results.append(row)
    (out / 'comparison.json').write_text(json.dumps({'source': args.source, 'candidate': args.candidate,
        'scope': 'Real rock source shader, fixed near/grazing and independent receiver; no EEngine FPS qualification',
        'results': results}, indent=2), encoding='utf8')


if __name__ == '__main__':
    main()
