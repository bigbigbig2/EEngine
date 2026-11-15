"""Read source render/shader parameters without evaluating, saving or exporting.

Complements the structural audit with ramps, blend modes and material displacement
settings. Accepts run_v2.ps1 arguments; never invokes a render or dependency graph.
"""
import argparse
import json
import math
import sys
import time
from pathlib import Path

import bpy


def scalar(value):
    if isinstance(value, bpy.types.ID):
        return {"id_type": type(value).__name__, "name": value.name_full}
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if value is None or isinstance(value, (str, bool, int, float)):
        return value
    try:
        return [scalar(v) for v in value]
    except TypeError:
        return str(value)


def parameters(owner):
    if owner is None:
        return None
    result = {}
    for prop in owner.bl_rna.properties:
        if prop.identifier == "rna_type" or prop.type in {"POINTER", "COLLECTION"}:
            continue
        result[prop.identifier] = scalar(getattr(owner, prop.identifier))
    return result


def graph(tree):
    if tree is None:
        return None
    nodes = []
    for node in tree.nodes:
        row = {"name": node.name, "type": node.bl_idname,
               "parameters": parameters(node),
               "inputs": [{"identifier": s.identifier, "name": s.name,
                           "linked": s.is_linked,
                           "default": scalar(getattr(s, "default_value", None))}
                          for s in node.inputs],
               "internal_links": [[l.from_socket.identifier, l.to_socket.identifier]
                                  for l in node.internal_links]}
        for attribute in ("node_tree", "image", "object"):
            if hasattr(node, attribute):
                row[attribute] = scalar(getattr(node, attribute))
        if hasattr(node, "color_ramp"):
            ramp = node.color_ramp
            row["color_ramp"] = {"parameters": parameters(ramp), "elements": [
                {"position": e.position, "color": list(e.color)} for e in ramp.elements]}
        if hasattr(node, "mapping") and hasattr(node.mapping, "curves"):
            row["curves"] = [{"points": [list(p.location) for p in c.points]}
                             for c in node.mapping.curves]
        nodes.append(row)
    return {"name": tree.name, "nodes": nodes, "links": [
        [l.from_node.name, l.from_socket.identifier, l.to_node.name,
         l.to_socket.identifier] for l in tree.links]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--name", default="semantics")
    parser.add_argument("--mode")
    parser.add_argument("--object")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    start = time.monotonic()
    report = {"schema": "pine-render-semantics-v1", "source": bpy.data.filepath,
              "blender": bpy.app.version_string,
              "scope": "source RNA values only; no render, conversion or depsgraph evaluation",
              "scenes": {}, "materials": [], "shader_groups": [], "worlds": [],
              "cameras": [], "objects": []}
    for scene in bpy.data.scenes:
        report["scenes"][scene.name] = {
            "frame": scene.frame_current, "camera": scalar(scene.camera),
            "render": parameters(scene.render), "cycles": parameters(scene.cycles),
            "view_settings": parameters(scene.view_settings),
            "display_settings": parameters(scene.display_settings),
            "units": parameters(scene.unit_settings),
            "view_layers": [{"name": layer.name, "use": layer.use,
                             "material_override": scalar(layer.material_override)}
                            for layer in scene.view_layers],
            "compositor": graph(getattr(scene, "node_tree", None))}
    for material in bpy.data.materials:
        report["materials"].append({"name": material.name,
            "parameters": parameters(material),
            "cycles": parameters(material.cycles), "graph": graph(material.node_tree)})
    report["shader_groups"] = [graph(group) for group in bpy.data.node_groups
                               if group.bl_idname == "ShaderNodeTree"]
    report["worlds"] = [{"name": world.name, "parameters": parameters(world),
                         "graph": graph(world.node_tree)} for world in bpy.data.worlds]
    for obj in bpy.data.objects:
        row = {"name": obj.name, "type": obj.type,
               "collections": [c.name for c in obj.users_collection],
               "scenes": [s.name for s in obj.users_scene],
               "hide_render": obj.hide_render, "matrix_world": [list(r) for r in obj.matrix_world],
               "cycles": parameters(obj.cycles),
               "material_slots": [{"name": s.name, "link": s.link,
                                   "material": scalar(s.material)} for s in obj.material_slots],
               "visibility": {k: getattr(obj, k) for k in (
                   "visible_camera", "visible_shadow", "visible_diffuse", "visible_glossy",
                   "visible_transmission", "visible_volume_scatter")}}
        report["objects"].append(row)
        if obj.type == "CAMERA":
            report["cameras"].append({**row, "data": parameters(obj.data),
                                      "dof": parameters(obj.data.dof)})
    report["seconds"] = time.monotonic() - start
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / (args.name + ".json")).write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print("SEMANTICS_DONE", len(report["materials"]), report["seconds"], flush=True)


if __name__ == "__main__":
    main()
