"""Read-only supplement for an authenticated R0 source-material manifest.
Usage: pinned blender -b source.blend --python-exit-code 2 --python source-node-supplement.py -- old-scene-info.json output.json
Never normalizes, renders, saves a .blend, exports geometry or cooks textures.
Every node's existing name, type, input socket/value and links must match the authenticated old contract.
Linked library source material names are resolved only through an exact graph match.
"""
import bpy,json,hashlib,sys,os
sys.path.insert(0,os.path.dirname(os.path.realpath(__file__)))
from authored_sky import source_curve_table,source_xyz_matrix,f32
import numpy as np
args=sys.argv[sys.argv.index('--')+1:]
oldpath,outpath=args
data=json.load(open(oldpath,encoding='utf8')); mats=[]
space=source_xyz_matrix(); assert space['sceneLinear']=='Linear Rec.709',space['sceneLinear']
luminance=[f32(v) for v in np.linalg.inv(np.asarray(space['xyzToLinearRgb'],dtype=np.float32))[1]]
def val(v):
 if isinstance(v,(str,bool,int,float)): return v
 try: return [float(x) for x in v]
 except(TypeError,ValueError):return None
def record(n):
 return {"name":n.name,"type":n.bl_idname,"inputs":[{"socket":s.name,"identifier":s.identifier,"value":val(getattr(s,"default_value",None)),"links":[[l.from_node.name,l.from_socket.identifier] for l in s.links]} for s in n.inputs]}
def compatible(a,b):
 # JSON numeric values are f32 source snapshots, including negative zero equivalence.
 return a==b
for env in data['sourceMaterialContracts']:
 c=json.loads(env['payload']); assert hashlib.sha256(env['payload'].encode('utf8')).hexdigest()==env['digest']
 if c['kind']!='independent-closure-mix':continue
 oldname=c['material']; candidates=[m for m in bpy.data.materials if m.use_nodes and m.node_tree and m.name in (oldname,oldname.removeprefix('L_'))]; oldnodes={n['name']:n for n in c['sourceNodes']}; candidates=[m for m in candidates if set(oldnodes)=={n.name for n in m.node_tree.nodes} and all(all(oldnodes[n.name][k]==v for k,v in record(n).items()) for n in m.node_tree.nodes)]; assert len(candidates)==1,(oldname,[m.name for m in candidates]); mat=candidates[0]
 nodes=mat.node_tree.nodes; old={n['name']:n for n in c['sourceNodes']}; assert set(old)=={n.name for n in nodes}, c['material']
 supplements={}
 for n in nodes:
  o=old[n.name]; actual=record(n)
  for k,v in actual.items():assert compatible(o[k],v),(mat.name,n.name,k,o[k],v)
  r={attr:val(getattr(n,attr)) for attr in ('attribute_name','attribute_type','blend_type','data_type','factor_mode','clamp_factor','clamp_result','use_clamp','vector_type','noise_dimensions','noise_type','normalize','wave_type','bands_direction','rings_direction','wave_profile','projection_blend','is_active_output','uv_map','from_instancer') if hasattr(n,attr)}
  if n.bl_idname=='ShaderNodeRGB':r['outputDefaults']={s.identifier:val(s.default_value) for s in n.outputs if hasattr(s,'default_value')}
  if getattr(n,'mapping',None) and n.bl_idname=='ShaderNodeRGBCurve':
   m=n.mapping
   r['curveMapping']={"useClip":m.use_clip,"clipMin":[m.clip_min_x,m.clip_min_y],"clipMax":[m.clip_max_x,m.clip_max_y],"extend":m.extend,"tone":m.tone,"blackLevel":list(m.black_level),"whiteLevel":list(m.white_level),"curves":[[{"location":list(p.location),"handleType":p.handle_type} for p in cv.points] for cv in m.curves]}
   if m.tone=='STANDARD' and list(m.black_level)==[0,0,0] and list(m.white_level)==[1,1,1]:
    r['curveTable']=source_curve_table(m)
  if r: supplements[n.name]=r
 # Scene coordinate/attribute identities are mesh-level, not guessed from node names.
 use=[]
 for ob in bpy.data.objects:
  if ob.type!='MESH' or not any(slot.material==mat for slot in ob.material_slots): continue
  mesh=ob.data
  use.append({"object":ob.name,"data":mesh.name,"texspaceLocation":list(mesh.texspace_location),"texspaceSize":list(mesh.texspace_size),"uvLayers":[x.name for x in mesh.uv_layers],"activeUV":mesh.uv_layers.active.name if mesh.uv_layers.active else None,"attributes":[{"name":a.name,"domain":a.domain,"type":a.data_type} for a in mesh.attributes]})
 library=mat.library.filepath if mat.library else None
 library_sha=hashlib.sha256(open(bpy.path.abspath(library),"rb").read()).hexdigest() if library else None
 mats.append({"material":oldname,"originalName":mat.name,"library":library,"librarySha256":library_sha,"contractDigest":env['digest'],"nodeFields":supplements,"meshConsumers":use,"sourceLinearRgbToY":luminance,"sourceColorSpace":space})
result={"schema":"eengine-source-node-supplement-v1","blenderVersion":bpy.app.version_string,"blendSha256":hashlib.sha256(open(bpy.data.filepath,'rb').read()).hexdigest(),"materials":mats}
json.dump(result,open(outpath,'w',encoding='utf8'),ensure_ascii=False,sort_keys=True,separators=(',',':'));print("SOURCE_NODE_SUPPLEMENT",len(mats),result['blendSha256'])
