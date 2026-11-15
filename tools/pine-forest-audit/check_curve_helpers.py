"""Check non-GN control curves have no omitted renderable mesh; never save."""
import json
import sys
from pathlib import Path
import bpy

output = Path(sys.argv[sys.argv.index('--out') + 1])
rows = []
for name in ('path', 'river_bed'):
    obj = bpy.data.objects[name]
    mesh = obj.to_mesh()
    try:
        rows.append(dict(object=name, modifiers=len(obj.modifiers),
            bevel_depth=obj.data.bevel_depth, extrude=obj.data.extrude,
            triangles=sum(max(0, p.loop_total-2) for p in mesh.polygons) if mesh else 0))
    finally:
        obj.to_mesh_clear()
(output / 'curve-helpers.json').write_text(json.dumps(rows, indent=2), encoding='utf8')
print('CURVE_HELPERS', rows, flush=True)
