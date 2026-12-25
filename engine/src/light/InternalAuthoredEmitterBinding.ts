/** Private immutable source-to-runtime placement proof for authored area proposals. */
const expected = new WeakMap<object, ReadonlyMap<number, string>>();
const admitted = new WeakMap<object, Map<number, { identity: string; matrix: Float32Array }>>();
export function registerAuthoredEmitterPlacements(release: object, placements: ReadonlyMap<number, string>): void {
  if (expected.has(release) || [...placements].some(([id,key])=>!Number.isSafeInteger(id)||id<0||!key)) throw new Error("Invalid authored emitter placement proof");
  expected.set(release,new Map(placements));
}
export function bindAuthoredEmitterRuntime(release: object, source: object, ids: Uint32Array, runtimeIds: Float64Array, matrices: Float32Array): void {
  const wanted=expected.get(release); if(!wanted)return;
  const selected=new Map<number,{identity:string;matrix:Float32Array}>();
  for(let i=0;i<ids.length;i++){const key=wanted.get(ids[i]!);if(key)selected.set(runtimeIds[i]!,{identity:key,matrix:matrices.slice(i*16,i*16+16)});}
  if(selected.size)admitted.set(source,selected);
}
export function authoredEmitterPlacementIdentity(source: object, id: number, matrix: Float32Array): string|undefined {
  const row=admitted.get(source)?.get(id); return row&&row.matrix.every((v,i)=>Object.is(v,matrix[i]))?row.identity:undefined;
}
