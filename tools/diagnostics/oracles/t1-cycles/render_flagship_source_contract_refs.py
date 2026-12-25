"""Private canonical B extension for an authenticated authored source contract.

The ordinary source A producer and its original identity remain unmodified.
Only source fields with an admitted production input are restored. Unsupported
independent closures retain the published canonical approximation, with raw
source truth in the sidecar (not a false B/C equivalence claim).
"""
import hashlib
import json
import os
import sys
import bpy
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import render_flagship_refs as base

original_build=base.build_canonical_scene

def build(scene_info, glb_path, scene_info_path=""):
    scene=original_build(scene_info,glb_path,scene_info_path)
    contracts=scene_info.get("sourceMaterialContracts",[])
    binding=scene_info.get("sourceMaterialBinding")
    if not contracts or not binding or binding.get("sourceSha256") != base.sha256_file(glb_path):
        raise ValueError("Unqualified authored source material reference")
    by_name={p["material"]:p for p in contracts}
    if len(binding["entries"])!=len(by_name): raise ValueError("Unpaired material product slots")
    for entry in binding["entries"]:
        envelope=by_name[entry["exportMaterial"]]
        payload=envelope["payload"]
        if hashlib.sha256(payload.encode()).hexdigest()!=entry["digest"] or envelope["digest"]!=entry["digest"]:
            raise ValueError("Source material payload changed")
        profile=json.loads(payload)
        if profile.get("kind")!="pure-glass": continue
        if "height-source-expression" in profile.get("unresolved",[]) and not profile.get("height"): continue
        mat=bpy.data.materials.get(profile["material"])
        if not mat: raise ValueError("Missing actual imported source material")
        scalar=profile["scalar"]; tree=mat.node_tree
        tree.nodes.clear()
        out=tree.nodes.new("ShaderNodeOutputMaterial")
        glass=tree.nodes.new("ShaderNodeBsdfGlass")
        glass.distribution=scalar["distribution"]
        glass.inputs["Color"].default_value=(*scalar["color"],1)
        glass.inputs["Roughness"].default_value=scalar["roughness"]
        glass.inputs["IOR"].default_value=scalar["ior"]
        tree.links.new(glass.outputs["BSDF"],out.inputs["Surface"])
        if profile.get("height"):
            h=profile["height"]
            raw=os.path.join(os.path.dirname(scene_info_path),h["image"]["asset"])
            if base.sha256_file(raw)!=h["image"]["sha256"]: raise ValueError("Source height image changed")
            image=bpy.data.images.load(raw,check_existing=False);image.colorspace_settings.name="Non-Color"
            tex=tree.nodes.new("ShaderNodeTexImage");tex.image=image;tex.extension="REPEAT";tex.interpolation="Linear"
            bump=tree.nodes.new("ShaderNodeBump")
            bump.inputs["Strength"].default_value=h["strength"]
            bump.inputs["Distance"].default_value=h["distance"]
            bump.inputs["Filter Width"].default_value=h["filterWidth"]
            tree.links.new(tex.outputs["Color"],bump.inputs["Height"])
            tree.links.new(bump.outputs["Normal"],glass.inputs["Normal"])
    return scene

base.build_canonical_scene=build
if __name__=="__main__":
    base.main()
