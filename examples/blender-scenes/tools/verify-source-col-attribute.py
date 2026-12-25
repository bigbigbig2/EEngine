"""Read-only source vertex-color identity proof using pinned Blender.
Compare triangle corner (exact glTF f32 POSITION/UV, exact target u16 RGB) multisets
against evaluated source mesh, retaining multiplicities. A non-match never admits replacement.
Usage: blender -b source.blend --python-exit-code 2 --python verify-source-col-attribute.py -- source.glb node-supplement.json out.json
"""
import bpy,sys,json,struct,collections,hashlib
args=sys.argv[sys.argv.index('--')+1:]; glb_path,supp_path,out=args
supp=json.load(open(supp_path,encoding='utf8'))
wanted={m['material']:m for m in supp['materials'] if any(n.get('attribute_name')=='Col' for n in m['nodeFields'].values())}
with open(glb_path,'rb') as f:f.read(12);n,t=struct.unpack('<II',f.read(8));g=json.loads(f.read(n));n,t=struct.unpack('<II',f.read(8));binary=f.read(n)
def values(idx):
 a=g['accessors'][idx];v=g['bufferViews'][a['bufferView']];comp={5121:'B',5123:'H',5125:'I',5126:'f'}[a['componentType']];w={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}[a['type']];fmt='<'+w*comp;step=v.get('byteStride',struct.calcsize(fmt));offset=v.get('byteOffset',0)+a.get('byteOffset',0)
 return [struct.unpack_from(fmt,binary,offset+i*step) for i in range(a['count'])]
def f32(x):return struct.unpack('<f',struct.pack('<f',x))[0]
def position_key(v):return tuple(f32(x) for x in v)
def key(v,uv,c):
 # Exact linear u16 color and exporter f32 geometry/UV, including f32(1-v).
 return (position_key(v),tuple(f32(x) for x in uv),tuple(c))
def counter_glb(pr):
 attrs=pr['attributes'];pos=values(attrs['POSITION']);uv=values(attrs['TEXCOORD_0']);cols=values(attrs['COLOR_1']);idx=[x[0] for x in values(pr['indices'])]
 assert g['accessors'][attrs['COLOR_1']]['componentType']==5123 and g['accessors'][attrs['COLOR_1']].get('normalized')
 return collections.Counter(tuple(sorted(key(pos[i],uv[i],cols[i]) for i in idx[j:j+3])) for j in range(0,len(idx),3))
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
 if a and (a.domain!='CORNER' or not uv):continue
 if not a:continue
 for s,name in enumerate(names):
  if name not in matnames:continue
  tris=collections.Counter()
  for tri in mesh.loop_triangles:
   if tri.material_index!=s:continue
   items=[]
   for l in tri.loops:
    x,y,z=mesh.vertices[mesh.loops[l].vertex_index].co;u,v=uv.data[l].uv;c=a.data[l].color;cq=[round(float(x)*65535) for x in c]
    items.append(key((x,z,-y),(u,1-v),cq))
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
  if 'COLOR_1' not in attrs:result['status']='NO_COLOR1';results.append(result);continue
  if 'COLOR_0' not in attrs:result['status']='NO_DUMMY_COLOR0';results.append(result);continue
  color0=values(attrs['COLOR_0']);result['dummyWhite']=all(all(v==255 for v in c) for c in color0)
  if not result['dummyWhite']:result['status']='COLOR0_NOT_WHITE';results.append(result);continue
  tgt=counter_glb(pr);matches=[(o,d) for o,d,src in candidates[wanted[mat]['originalName']] if src==tgt]
  result['status']='PASS' if matches else 'NO_EXACT_MATCH';result['matches']=matches;result['triangleCount']=sum(tgt.values());result['color1Accessor']=attrs['COLOR_1'];result['color0Accessor']=attrs['COLOR_0']
  results.append(result)
res={'glbSha256':hashlib.sha256(open(glb_path,'rb').read()).hexdigest(),'results':results}
json.dump(res,open(out,'w',encoding='utf8'),indent=2);print('COL_PROOF',collections.Counter(r['status'] for r in results));print('WHITE',[(r['status'],r['mesh'],r.get('matches')) for r in results if r['material']=='white_glossPaint'])
