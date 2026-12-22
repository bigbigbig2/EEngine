#!/usr/bin/env python3
"""
Inspect a .blend file using Blender 5.3+ depsgraph and emit a structured JSON report:
- evaluated triangle / unique mesh / instance / object counts & world bounds (converted to EEngine Y-up)
- image textures (packed/external/missing, resolutions)
- material shader classification (native Principled / simple legacy Mix/Glass/Emission / procedural bake-needed)
- lights (SUN/AREA/POINT/SPOT + node Emission multiplier), world type, cameras, view_settings (AgX/Exposure)
"""
import json
import math
import os
import sys

import bpy
from mathutils import Vector


def b2e_vec(v):
    return [float(v[0]), float(v[2]), float(-v[1])]


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    out_path = None
    for i, a in enumerate(argv):
        if a == "--out" and i + 1 < len(argv):
            out_path = argv[i + 1]
    return out_path


PROCEDURAL_NODE_TYPES = {
    "ShaderNodeTexNoise",
    "ShaderNodeTexVoronoi",
    "ShaderNodeTexWave",
    "ShaderNodeTexMagic",
    "ShaderNodeTexMusgrave",
    "ShaderNodeTexBrick",
    "ShaderNodeTexChecker",
    "ShaderNodeTexGradient",
    "ShaderNodeTexGabor",
    "ShaderNodeTexWhiteNoise",
    "ShaderNodeAmbientOcclusion",
    "ShaderNodeNewGeometry",
    "ShaderNodeObjectInfo",
    "ShaderNodeLayerWeight",
    "ShaderNodeFresnel",
    "ShaderNodeValToRGB",
    "ShaderNodeMix",
    "ShaderNodeMixRGB",
    "ShaderNodeHueSaturation",
    "ShaderNodeBrightContrast",
    "ShaderNodeRGBCurve",
    "ShaderNodeGamma",
    "ShaderNodeInvert",
    "ShaderNodeMath",
    "ShaderNodeVectorMath",
    "ShaderNodeBump",
    "ShaderNodeDisplacement",
}


def classify_material(mat):
    if mat is None:
        return {"name": "<none>", "tier": "none", "nodes": []}
    if not mat.use_nodes or mat.node_tree is None:
        return {"name": mat.name, "tier": "legacy-no-nodes", "nodes": []}
    nt = mat.node_tree
    node_types = sorted({n.bl_idname for n in nt.nodes})
    has_principled = "ShaderNodeBsdfPrincipled" in node_types
    has_proc = any(t in PROCEDURAL_NODE_TYPES for t in node_types)
    has_legacy_bsdf = any(
        t in {
            "ShaderNodeBsdfDiffuse",
            "ShaderNodeBsdfGlossy",
            "ShaderNodeBsdfGlass",
            "ShaderNodeBsdfRefraction",
            "ShaderNodeBsdfTransparent",
            "ShaderNodeBsdfTranslucent",
            "ShaderNodeBsdfVelvet",
            "ShaderNodeBsdfSheen",
            "ShaderNodeMixShader",
            "ShaderNodeAddShader",
            "ShaderNodeEmission",
        }
        for t in node_types
    )
    has_volume = any("Volume" in t for t in node_types)
    if has_principled and not has_legacy_bsdf and not has_proc:
        tier = "A-native-principled"
    elif not has_proc and has_legacy_bsdf:
        tier = "B-legacy-simple"
    else:
        tier = "C-procedural-or-complex"
    return {
        "name": mat.name,
        "tier": tier,
        "hasVolume": has_volume,
        "nodeCount": len(nt.nodes),
        "nodeTypes": node_types,
    }


def main():
    out_path = parse_args()
    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()

    unique_meshes = {}
    instance_count = 0
    total_tris = 0
    total_verts = 0
    particle_systems = []
    bmin = [math.inf, math.inf, math.inf]
    bmax = [-math.inf, -math.inf, -math.inf]

    for obj in scene.objects:
        if obj.particle_systems:
            for ps in obj.particle_systems:
                particle_systems.append({
                    "object": obj.name,
                    "name": ps.name,
                    "type": ps.settings.type,
                    "renderType": ps.settings.render_type,
                    "count": ps.settings.count,
                })

    for inst in depsgraph.object_instances:
        ob = inst.object
        if ob.type != "MESH" or ob.hide_render:
            continue
        mesh = ob.to_mesh(preserve_all_data_layers=False, depsgraph=depsgraph)
        if mesh is None:
            continue
        try:
            mesh.calc_loop_triangles()
            tri_count = len(mesh.loop_triangles)
            vert_count = len(mesh.vertices)
            if tri_count == 0:
                continue
            instance_count += 1
            total_tris += tri_count
            total_verts += vert_count
            key = ob.data.name if ob.data else ob.name
            if key not in unique_meshes:
                unique_meshes[key] = tri_count
            mw = inst.matrix_world
            for corner in ob.bound_box:
                wp = mw @ Vector(corner)
                ep = b2e_vec(wp)
                for a in range(3):
                    bmin[a] = min(bmin[a], ep[a])
                    bmax[a] = max(bmax[a], ep[a])
        finally:
            ob.to_mesh_clear()

    images = []
    missing_images = []
    for img in bpy.data.images:
        if img.name in ("Render Result", "Viewer Node"):
            continue
        w, h = img.size[0], img.size[1]
        packed = img.packed_file is not None
        abs_path = bpy.path.abspath(img.filepath) if img.filepath else ""
        exists = packed or (bool(abs_path) and os.path.exists(abs_path))
        rec = {
            "name": img.name,
            "width": int(w),
            "height": int(h),
            "packed": packed,
            "exists": exists,
            "colorspace": img.colorspace_settings.name,
            "source": img.source,
            "filepath": img.filepath,
        }
        images.append(rec)
        if not exists:
            missing_images.append(rec)

    used_mats = []
    seen_mats = set()
    for obj in scene.objects:
        if obj.type != "MESH" or obj.hide_render:
            continue
        for slot in obj.material_slots:
            if slot.material and slot.material.name not in seen_mats:
                seen_mats.add(slot.material.name)
                used_mats.append(classify_material(slot.material))

    tier_counts = {}
    for m in used_mats:
        tier_counts[m["tier"]] = tier_counts.get(m["tier"], 0) + 1

    lights = []
    for obj in scene.objects:
        if obj.type != "LIGHT" or obj.hide_render:
            continue
        ld = obj.data
        node_types = []
        node_strength = None
        if getattr(ld, "use_nodes", False) and ld.node_tree:
            node_types = sorted({n.bl_idname for n in ld.node_tree.nodes})
            em = next((n for n in ld.node_tree.nodes if n.bl_idname == "ShaderNodeEmission"), None)
            if em:
                node_strength = float(em.inputs["Strength"].default_value)
        lights.append({
            "name": obj.name,
            "type": ld.type,
            "energy": float(ld.energy),
            "color": [round(float(c), 4) for c in ld.color],
            "positionEngine": [round(x, 4) for x in b2e_vec(obj.matrix_world.translation)],
            "size": float(getattr(ld, "size", 0.0)),
            "sizeY": float(getattr(ld, "size_y", getattr(ld, "size", 0.0))),
            "shape": getattr(ld, "shape", None),
            "spotSizeDeg": round(math.degrees(ld.spot_size), 2) if ld.type == "SPOT" else None,
            "spotBlend": round(float(ld.spot_blend), 3) if ld.type == "SPOT" else None,
            "nodeStrength": node_strength,
            "nodeTypes": node_types,
            "portal": bool(getattr(ld, "is_portal", False)),
        })

    world_info = None
    if scene.world:
        w = scene.world
        w_nodes = sorted({n.bl_idname for n in w.node_tree.nodes}) if (w.use_nodes and w.node_tree) else []
        world_info = {"name": w.name, "nodeTypes": w_nodes}

    cameras = []
    for obj in scene.objects:
        if obj.type != "CAMERA":
            continue
        cd = obj.data
        mw = obj.matrix_world
        fwd = (mw.to_3x3() @ Vector((0, 0, -1))).normalized()
        cameras.append({
            "name": obj.name,
            "active": scene.camera == obj,
            "positionEngine": [round(x, 4) for x in b2e_vec(mw.translation)],
            "forwardEngine": [round(x, 4) for x in b2e_vec(fwd)],
            "lens": round(float(cd.lens), 2),
            "sensorFit": cd.sensor_fit,
            "sensorWidth": round(float(cd.sensor_width), 2),
            "sensorHeight": round(float(cd.sensor_height), 2),
            "clipStart": float(cd.clip_start),
            "clipEnd": float(cd.clip_end),
        })

    emissive_meshes = []
    for obj in scene.objects:
        if obj.type != "MESH" or obj.hide_render:
            continue
        for slot in obj.material_slots:
            m = slot.material
            if m and m.use_nodes and m.node_tree:
                if any(n.bl_idname == "ShaderNodeEmission" for n in m.node_tree.nodes):
                    emissive_meshes.append({"object": obj.name, "material": m.name})

    report = {
        "blend": bpy.data.filepath,
        "blenderVersion": bpy.app.version_string,
        "renderEngine": scene.render.engine,
        "resolution": [scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage],
        "unitScale": float(scene.unit_settings.scale_length),
        "viewSettings": {
            "displayDevice": scene.display_settings.display_device,
            "viewTransform": scene.view_settings.view_transform,
            "look": scene.view_settings.look,
            "exposure": float(scene.view_settings.exposure),
            "gamma": float(scene.view_settings.gamma),
        },
        "geometry": {
            "uniqueMeshes": len(unique_meshes),
            "evaluatedInstances": instance_count,
            "totalTriangles": total_tris,
            "totalVertices": total_verts,
            "boundsEngine": {
                "min": [round(x, 3) for x in bmin] if math.isfinite(bmin[0]) else None,
                "max": [round(x, 3) for x in bmax] if math.isfinite(bmax[0]) else None,
            },
            "particleSystems": particle_systems,
        },
        "textures": {
            "count": len(images),
            "missingCount": len(missing_images),
            "missing": [m["name"] for m in missing_images],
            "maxDim": max([max(i["width"], i["height"]) for i in images], default=0),
            "items": images[:25],
        },
        "materials": {
            "usedCount": len(used_mats),
            "tierCounts": tier_counts,
            "details": used_mats,
        },
        "lights": lights,
        "emissiveMeshes": emissive_meshes[:20],
        "world": world_info,
        "cameras": cameras,
    }
    text = json.dumps(report, indent=2, ensure_ascii=False)
    if out_path:
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    print(json.dumps({
        "blend": os.path.basename(bpy.data.filepath),
        "geometry": report["geometry"],
        "textures": {k: v for k, v in report["textures"].items() if k != "items"},
        "materials": {"usedCount": report["materials"]["usedCount"], "tierCounts": tier_counts},
        "lightsCount": len(lights),
        "lights": lights,
        "emissiveMeshCount": len(emissive_meshes),
        "world": world_info,
        "viewSettings": report["viewSettings"],
        "cameras": cameras,
    }, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
