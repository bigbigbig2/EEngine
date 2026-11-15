"""Controlled Cycles references from the original scene. Never saves the blend."""
import argparse
import json
import sys
import time
from pathlib import Path

import bpy
from mathutils import Matrix, Vector


def look_at(camera, eye, target, up):
    camera.location = Vector(eye)
    direction = Vector(target) - camera.location
    camera.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--manifest', required=True)
    parser.add_argument('--samples', type=int, default=8)
    parser.add_argument('--width', type=int, default=320)
    parser.add_argument('--height', type=int, default=180)
    parser.add_argument('--only', default='')
    parser.add_argument('--device', choices=['CPU', 'OPTIX', 'CUDA'], default='CPU')
    parser.add_argument('--raw-beauty', action='store_true')
    parser.add_argument('--denoise', action='store_true')
    parser.add_argument('--adaptive-threshold', type=float, default=.01)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    output = Path(args.out)
    output.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(Path(args.manifest).read_text(encoding='utf8'))
    cameras = json.loads((Path(args.manifest).parent / 'cameras.json').read_text(encoding='utf8'))['cameras']
    scene = bpy.data.scenes['main_scene']
    scene.frame_set(manifest['frame'])
    scene.render.engine = 'CYCLES'
    scene.render.resolution_x = args.width
    scene.render.resolution_y = args.height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.film_transparent = False
    scene.render.use_compositing = not args.raw_beauty
    scene.cycles.samples = args.samples
    scene.cycles.use_denoising = args.denoise
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = args.adaptive_threshold
    selected_devices = []
    if args.device == 'CPU':
        scene.cycles.device = 'CPU'
    else:
        preferences = bpy.context.preferences.addons['cycles'].preferences
        preferences.compute_device_type = args.device
        preferences.get_devices()
        for device in preferences.devices:
            device.use = device.type == args.device
            if device.use:
                selected_devices.append({'name': device.name, 'type': device.type, 'id': device.id})
        if not selected_devices:
            raise RuntimeError('Requested Cycles device unavailable: ' + args.device)
        scene.cycles.device = 'GPU'
    scene.cycles.texture_limit = '2048'
    scene.cycles.texture_limit_render = '2048'
    if args.only:
        cameras = [c for c in cameras if c['id'] == args.only]
    results = []
    def write_report():
        report = {'schema': 'pine-reference-render-v1', 'source': bpy.data.filepath,
                  'frame': manifest['frame'], 'samples': args.samples,
                  'resolution': [args.width, args.height], 'engine': scene.render.engine,
                  'device': args.device, 'selected_devices': selected_devices,
                  'denoising': scene.cycles.use_denoising,
                  'adaptive_threshold': scene.cycles.adaptive_threshold,
                  'compositor': scene.render.use_compositing,
                  'texture_limit_render': scene.cycles.texture_limit_render,
                  'view_transform': scene.view_settings.view_transform,
                  'look': scene.view_settings.look, 'exposure': scene.view_settings.exposure,
                  'scope': 'controlled source Cycles references; no save/export/cook',
                  'status': 'completed' if len(results) == len(cameras) and all(r['status'] == 'rendered' for r in results) else 'in_progress_or_failed',
                  'results': results}
        (output / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf8')
        return report
    write_report()
    for row in cameras:
        camera = bpy.data.objects.get('PineReferenceCamera')
        if camera is None:
            camera = bpy.data.objects.new('PineReferenceCamera', bpy.data.cameras.new('PineReferenceCamera'))
            scene.collection.objects.link(camera)
        camera.data.lens = float(row.get('lens', 25.0))
        camera.data.sensor_width = 36
        camera.data.clip_start = float(row.get('clip_start', .1))
        camera.data.clip_end = float(row.get('clip_end', 465.7))
        if 'matrix_world' in row:
            camera.matrix_world = Matrix(row['matrix_world'])
            for axis in range(4):
                for column in range(4):
                    if abs(camera.matrix_world[axis][column] - row['matrix_world'][axis][column]) > 1e-6:
                        raise RuntimeError('Reference camera matrix assignment differs from frozen source')
        else:
            look_at(camera, row['eye'], row['target'], row.get('up', [0, 0, 1]))
        scene.camera = camera
        path = output / f"{row['id']}.png"
        scene.render.filepath = str(path)
        started = time.monotonic()
        try:
            bpy.ops.render.render(write_still=True, scene=scene.name)
            results.append({'id': row['id'], 'path': str(path), 'bytes': path.stat().st_size,
                            'seconds': time.monotonic() - started, 'status': 'rendered',
                            'matrix_world': [list(r) for r in camera.matrix_world],
                            'lens': camera.data.lens})
            write_report()
            print('REFERENCE_CAMERA_DONE', row['id'], time.monotonic() - started, flush=True)
        except Exception as error:
            results.append({'id': row['id'], 'path': str(path),
                            'seconds': time.monotonic() - started, 'status': 'failed',
                            'error': repr(error)})
            write_report()
            raise
    report = write_report()
    print('REFERENCE_RENDER_DONE', json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
