"""Canonical B restores the authored source sky model independently of EEngine.
Source A producer/identity remains byte-identical; the angular residual image
and integrated finite disk are compared against this actual source closure."""
import json
import os
import sys
import bpy
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import render_flagship_refs as base

def build_with_authored_sky(original):
    def build(scene_info,glb_path,scene_info_path=""):
        world=scene_info.get("world",{})
        source=world.get("authoredSky")
        if not source:
            return original(scene_info,glb_path,scene_info_path)
        if source.get("protocol")!="eengine-authored-world-sky-v1":
            raise ValueError("Unknown authored World source representation")
        # The shared builder reconstructs identical geometry, lights and cameras.
        # Do not feed the engine's approximate baked angular representation back as truth.
        canonical=dict(scene_info)
        canonical["world"]={"kind":"background","color":[0,0,0],"strength":0.0}
        scene=original(canonical,glb_path,scene_info_path)
        nt=scene.world.node_tree
        out=next(n for n in nt.nodes if n.bl_idname=="ShaderNodeOutputWorld")
        bg=next(n for n in nt.nodes if n.bl_idname=="ShaderNodeBackground")
        sky=nt.nodes.new("ShaderNodeTexSky")
        params=source["parameters"]
        sky.sky_type=params["sky_type"]
        for key,value in params.items():
            if key=="sky_type":
                continue
            if not hasattr(sky,key):
                raise ValueError("Canonical authored sky parameter unsupported: "+key)
            setattr(sky,key,value)
        nt.links.new(sky.outputs["Color"],bg.inputs["Color"])
        bg.inputs["Strength"].default_value=float(source["backgroundStrength"])
        return scene
    return build

if __name__=="__main__":
    args=sys.argv[sys.argv.index("--")+1:]
    request=json.load(open(args[args.index("--request")+1],encoding="utf-8"))
    if request.get("sourceMaterialContract"):
        # The exact material extension wraps the same base producer.
        import render_flagship_source_contract_refs
    base.build_canonical_scene=build_with_authored_sky(base.build_canonical_scene)
    base.main()
