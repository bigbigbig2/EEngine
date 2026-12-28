import type {GiBroadUncertainBounds} from "./GiBroadUncertainBounds.js";
/** Private broad-risk tree, never a replacement geometry query. Every actual
 * conservative excluded-source box is retained as a leaf, no fixed prefix.
 * Preorder escape indices allow a stackless GPU segment rejection traversal. */
export const GI_BROAD_UNCERTAIN_RISK_NODE_WORDS=8;
export function packBroadUncertainRiskTree(boxes:readonly {readonly min:readonly number[];readonly max:readonly number[];readonly ordinal:number}[]):Uint32Array|null{
  if(boxes.some(b=>!Number.isSafeInteger(b.ordinal)||b.ordinal<0||b.ordinal>0x7ffffffe||b.min.length!==3||b.max.length!==3||!b.min.every((x,j)=>Number.isFinite(x)&&Number.isFinite(b.max[j])&&x<=b.max[j]!&&Math.abs(x)<=3.4028234663852886e38&&Math.abs(b.max[j]!)<=3.4028234663852886e38)))return null;
  if(boxes.length===0)return new Uint32Array(0);
  const out=new Uint32Array((2*boxes.length-1)*GI_BROAD_UNCERTAIN_RISK_NODE_WORDS),floats=new Float32Array(out.buffer);let next=0;
  const build=(indices:number[]):void=>{
    const node=next++,o=node*GI_BROAD_UNCERTAIN_RISK_NODE_WORDS;
    const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity],cl=[Infinity,Infinity,Infinity],ch=[-Infinity,-Infinity,-Infinity];
    for(const i of indices){const b=boxes[i]!;for(let a=0;a<3;a++){lo[a]=Math.min(lo[a]!,b.min[a]!);hi[a]=Math.max(hi[a]!,b.max[a]!);const c=(b.min[a]!+b.max[a]!)*.5;cl[a]=Math.min(cl[a]!,c);ch[a]=Math.max(ch[a]!,c);}}
    for(let a=0;a<3;a++){floats[o+a]=lo[a]!;floats[o+4+a]=hi[a]!;
      // Round toward the exterior, never let f64->f32 narrow a box.
      if(floats[o+a]!>lo[a]!)out[o+a]=(out[o+a]!&0x80000000)!==0?out[o+a]!+1:out[o+a]!-1;
      if(floats[o+4+a]!<hi[a]!)out[o+4+a]=(out[o+4+a]!&0x80000000)!==0?out[o+4+a]!-1:out[o+4+a]!+1;
    }
    if(indices.length===1){out[o+7]=(0x80000000|boxes[indices[0]!]!.ordinal)>>>0;}
    else{let axis=0;for(let a=1;a<3;a++)if(ch[a]!-cl[a]!>ch[axis]!-cl[axis]!)axis=a;indices.sort((i,j)=>(boxes[i]!.min[axis]!+boxes[i]!.max[axis]!)-(boxes[j]!.min[axis]!+boxes[j]!.max[axis]!));const mid=indices.length>>1;build(indices.slice(0,mid));build(indices.slice(mid));}
    out[o+3]=next;
  };
  build(Array.from({length:boxes.length},(_,i)=>i));return out;
}

/** Current actual source packet. Absent or unbounded exclusion coverage is
 * unresolved rather than an empty scene. */
export function packBroadUncertainRisk(bounds:GiBroadUncertainBounds,lease:number):Uint32Array|null{
 if(!bounds.complete||bounds.unboundedCount!==0||bounds.candidateCount!==bounds.boxes.length||!Number.isSafeInteger(lease)||lease<=0||lease>0xffffffff)return null;
 const tree=packBroadUncertainRiskTree(bounds.boxes);if(!tree)return null;
 const packet=new Uint32Array(4+tree.length);packet.set([tree.length/GI_BROAD_UNCERTAIN_RISK_NODE_WORDS,1,lease,bounds.boxes.length]);packet.set(tree,4);return packet;
}
export interface GiBroadUncertainRiskResources {readonly buffer:GPUBuffer;readonly size:number;readonly lease:number;readonly commandId:number}
