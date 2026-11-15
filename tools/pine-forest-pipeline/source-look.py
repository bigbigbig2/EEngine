"""Capture Blender 5.2 source compositor, illumination and complete live shader graphs."""
import argparse
import json
import sys
from pathlib import Path

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'pine-forest-audit'))
from inspect_render_semantics import graph, parameters


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    scene = bpy.data.scenes['main_scene']
    if scene.frame_current != 37:
        raise RuntimeError('Source frame changed; expected authored frame 37')
    report = {'schema': 'pine-source-look-v1', 'source': bpy.data.filepath,
              'frame': 37, 'compositor': graph(scene.compositing_node_group),
              'world': graph(scene.world.node_tree), 'lights': [],
              'materials': [], 'shader_groups': [], 'layers': []}
    for obj in scene.objects:
        if obj.type == 'LIGHT':
            report['lights'].append({'object': obj.name, 'data': parameters(obj.data),
                'cycles': parameters(obj.data.cycles), 'graph': graph(obj.data.node_tree),
                'matrix_world': [list(r) for r in obj.matrix_world]})
    for material in bpy.data.materials:
        report['materials'].append({'name': material.name, 'parameters': parameters(material),
                                    'graph': graph(material.node_tree)})
    report['shader_groups'] = [graph(g) for g in bpy.data.node_groups if g.bl_idname == 'ShaderNodeTree']
    def layer_tree(node):
        return {'collection': node.collection.name, 'exclude': node.exclude,
                'holdout': node.holdout, 'indirect_only': node.indirect_only,
                'children': [layer_tree(n) for n in node.children]}
    for layer in scene.view_layers:
        report['layers'].append({'name': layer.name, 'use': layer.use,
                                 'tree': layer_tree(layer.layer_collection)})
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / 'source-look.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
    print('SOURCE_LOOK_DONE', len(report['materials']), len(report['lights']), flush=True)


if __name__ == '__main__':
    main()
