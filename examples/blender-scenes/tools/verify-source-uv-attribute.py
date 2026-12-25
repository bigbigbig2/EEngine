"""Exact actual source primitive UV, including glTF f32(1-v), triangle multiset.
Pass selected source supplemental material set; unqualified missing geometry remains explicit.
"""
import bpy,sys,json,struct,collections,hashlib
args=sys.argv[sys.argv.index('--')+1:]; glb_path,supp_path,out=args
supp=json.load(open(supp_path,encoding='utf8'))
wanted={m['material']:m for m in supp['materials']}
with open(glb_path,'rb') as f:f.read(12);n,t=struct.unpack('<II',f.read(8));g=json.loads(f.read(n));n,t=struct.unpack('<II',f.read(8));binary=f.read(n)
def values(idx):
 a=g['accessors'][idx];v=g['bufferViews'][a['bufferView']];comp={5121:'B',5123:'H',5125:'I',5126:'f'}[a['componentType']];w={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}[a['type']];fmt='<'+w*comp;step=v.get('byteStride',struct.calcsize(fmt));offset=v.get('byteOffset',0)+a.get('byteOffset',0)
 return [struct.unpack_from(fmt,binary,offset+i*step) for i in range(a['count'])]
def f32(x):return struct.unpack('<f',struct.pack('<f',x))[0]
def position_key(v):return tuple(f32(x) for x in v)
def uv_key(v,uv):
 return (position_key(v),tuple(f32(x) for x in uv))
def counter_glb(pr):
 attrs=pr['attributes'];pos=values(attrs['POSITION']);uv=values(attrs['TEXCOORD_0']);idx=[x[0] for x in values(pr['indices'])]
 return collections.Counter(tuple(sorted(uv_key(pos[i],uv[i]) for i in idx[j:j+3])) for j in range(0,len(idx),3))
dg=bpy.context.evaluated_depsgraph_get(); candidates=collections.defaultdict(list); seen=set()
for inst in dg.object_instances:
 ob=inst.object
 if ob is None or ob.type!='MESH' or ob.hide_render or ob.data is None:continue
 names=tuple(s.material.name if s.material else '' for s in ob.material_slots)
 matnames={m['originalName'] for m in wanted.values()}
 if not matnames.intersection(names):continue
 ident=(ob.data.as_pointer(),names,tuple(m.type for m in ob.modifiers))
 if ident in seen: continue
 seen.add(ident)
 mesh=bpy.data.meshes.new_from_object(ob,preserve_all_data_layers=True,depsgraph=dg);mesh.calc_loop_triangles()
 a=mesh.color_attributes.get('Col');uv=mesh.uv_layers.active
 if not uv:continue
 for s,name in enumerate(names):
  if name not in matnames:continue
  tris=collections.Counter()
  for tri in mesh.loop_triangles:
   if tri.material_index!=s:continue
   items=[]
   for l in tri.loops:
    x,y,z=mesh.vertices[mesh.loops[l].vertex_index].co;u,v=uv.data[l].uv
    items.append(uv_key((x,z,-y),(u,1-v)))
   tris[tuple(sorted(items))]+=1
  if tris:candidates[name].append((ob.name,ob.data.name,tris))
results=[]
for mi,m in enumerate(g['meshes']):
 for pi,pr in enumerate(m['primitives']):
  if 'material' not in pr:continue
  mat=g['materials'][pr['material']]['name']
  if mat not in wanted:continue
  attrs=pr['attributes']
  result={'material':mat,'meshIndex':mi,'primitiveIndex':pi,'mesh':m.get('name')}
  if 'TEXCOORD_0' not in attrs:result['status']='NO_UV0';results.append(result);continue
  tgt=counter_glb(pr);matches=[(o,d) for o,d,src in candidates[wanted[mat]['originalName']] if src==tgt]
  result['status']='PASS' if matches else 'NO_EXACT_MATCH';result['comparison']=[{'object':o,'mesh':d,'triangles':sum(src.values()),'matchingTriangles':sum((src&tgt).values()),'onlySrcUniquePositionsUv':len(set(k for t in src for k in t)-set(k for t in tgt for k in t)),'onlyTgtUniquePositionsUv':len(set(k for t in tgt for k in t)-set(k for t in src for k in t))} for o,d,src in candidates[wanted[mat]['originalName']]];result['matches']=matches;result['triangleCount']=sum(tgt.values());result['uvAccessor']=attrs['TEXCOORD_0']
  results.append(result)
res={'glbSha256':hashlib.sha256(open(glb_path,'rb').read()).hexdigest(),'results':results}
json.dump(res,open(out,'w',encoding='utf8'),indent=2);print('UV_PROOF',collections.Counter(r['status'] for r in results));print('UV_RESULTS',[(r['status'],r['material'],r['mesh']) for r in results])
