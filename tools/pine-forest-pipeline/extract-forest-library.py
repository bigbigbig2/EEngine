"""Batch Render extraction, preserving tree component sharing and every source root.

Independent source snapshots are reusable. This writes no source blend, never
evaluates the entire forest scatter and never realizes a whole forest mesh.
"""
import argparse
import gc
import hashlib
import importlib.util
import json
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import bpy


def sha(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--manifest', required=True)
    parser.add_argument('--existing', required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out, frozen, previous = Path(args.out), Path(args.manifest), Path(args.existing)
    manifest = json.loads((frozen / 'manifest.json').read_text())
    if sha(bpy.data.filepath) != manifest['source']['sha256']:
        raise RuntimeError('Source blend identity changed')
    prototypes = json.loads((frozen / 'prototypes.json').read_text())
    members = json.loads((frozen / 'members.json').read_text())
    names = [p['object'] for p in prototypes]
    names += [m['object'] for m in members['ordinary'] if m['publish'] and m['object'] not in names]
    names += [m['object'] for m in members['generated_globals'] if m['publish'] and m['object'] not in names]
    cached = {}
    for folder in previous.iterdir():
        path = folder / 'prototype.json'
        snapshot = folder / 'prototype.blend'
        if not path.is_file() or not snapshot.is_file():
            continue
        record = json.loads(path.read_text())
        name = record['object']
        # Use component snapshots only for complex tree generators. Already
        # realized trees would erase the intended source sharing boundary.
        tree = name.startswith(('pine_', 'silver_fir_', 'fir_sapling_')) and name in names and any(
            m.type == 'NODES' for m in bpy.data.objects[name].modifiers)
        if tree and record.get('unique_meshes', 1) == 1:
            continue
        if name not in cached or record.get('unique_meshes', 1) > cached[name][1].get('unique_meshes', 1):
            cached[name] = (folder, record)
    spec = importlib.util.spec_from_file_location('pine_extract', Path(__file__).with_name('extract.py'))
    extract = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(extract)
    bpy.utils.register_class(extract.ExtractEngine)
    evaluation = bpy.data.scenes.new('PineLibraryEvaluation')
    evaluation.frame_set(37)
    camera = bpy.data.objects.new('LibraryExtractCamera', bpy.data.cameras.new('LibraryExtractCamera'))
    evaluation.collection.objects.link(camera)
    evaluation.camera = camera
    evaluation.render.engine = extract.ExtractEngine.bl_idname
    evaluation.render.resolution_x = evaluation.render.resolution_y = 1
    evaluation.render.resolution_percentage = 100
    result = {'schema': 'pine-forest-library-extraction-v1', 'source_sha256': manifest['source']['sha256'],
              'manifest_sha256': sha(frozen / 'manifest.json'), 'expected_objects': names, 'objects': [], 'failures': []}
    for name in names:
        started = time.monotonic()
        if name in cached:
            folder, record = cached[name]
            result['objects'].append({'object': name, 'snapshot': str(folder / 'prototype.blend'),
                'report': str(folder / 'prototype.json'), 'snapshot_sha256': sha(folder / 'prototype.blend'),
                'triangles': record['triangles'], 'components': len(record['components']), 'reused': True})
        else:
            source = bpy.data.objects[name]
            bypasses = []
            for modifier in source.modifiers:
                if modifier.type != 'NODES' or not modifier.node_group:
                    continue
                group = modifier.node_group
                for output in [n for n in group.nodes if n.type == 'GROUP_OUTPUT' and n.is_active_output]:
                    for socket in output.inputs:
                        for link in list(socket.links):
                            node = link.from_node
                            if node.bl_idname == 'GeometryNodeRealizeInstances':
                                incoming, = node.inputs['Geometry'].links
                                group.links.new(incoming.from_socket, socket)
                                bypasses.append(group.name + '/' + node.name)
            folder = out / name
            folder.mkdir(exist_ok=False)
            evaluation.collection.objects.link(source)
            extract.SNAPSHOT = bpy.data.scenes.new('PinePrototypeSnapshot')
            extract.SNAPSHOT.world = bpy.data.scenes['main_scene'].world
            extract.ARGS = SimpleNamespace(object=name, out=str(folder),
                assets=str(Path(__file__).parents[1] / 'pine-forest-audit/results-2026-11-14/assets.json'),
                component_audit='D:/data/opensourceModel/forest/audit-2026-11-14-independent/components-pine_01.json')
            extract.BYPASSES = bypasses
            extract.REPORT = None
            try:
                bpy.ops.render.render(scene=evaluation.name)
                if extract.REPORT is None:
                    raise RuntimeError('Missing Render extraction result: ' + name)
                record = extract.REPORT
                result['objects'].append({'object': name, 'snapshot': str(folder / 'prototype.blend'),
                    'report': str(folder / 'prototype.json'), 'snapshot_sha256': sha(folder / 'prototype.blend'),
                    'triangles': record['triangles'], 'components': len(record['components']), 'reused': False,
                    'seconds': time.monotonic() - started})
            except Exception as error:
                result['failures'].append({'object': name, 'reason': str(error)})
                (out / 'library.json').write_text(json.dumps(result, indent=2), encoding='utf8')
                raise
            finally:
                evaluation.collection.objects.unlink(source)
                for obj in list(extract.SNAPSHOT.objects):
                    mesh = obj.data
                    bpy.data.objects.remove(obj, do_unlink=True)
                    if mesh.users == 0:
                        bpy.data.meshes.remove(mesh)
                bpy.data.scenes.remove(extract.SNAPSHOT)
                gc.collect()
        (out / 'library.json').write_text(json.dumps(result, indent=2), encoding='utf8')
        print('LIBRARY_OBJECT_DONE', name, result['objects'][-1]['components'], flush=True)
    if len(result['objects']) != len(names):
        raise RuntimeError('Incomplete extraction library')
    print('LIBRARY_COMPLETE', len(names), flush=True)


if __name__ == '__main__':
    main()
