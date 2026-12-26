/** The complete query generation owns a single feedback bitmap addressed by
 * immutable outer leaf ordinal. Full exact variants have no prefix, no writable
 * leaf binding, and no feedback work. */
export const GI_MISSING_LEAF_FEEDBACK_WORDS = 2049;

export function giMissingLeafFeedbackWgsl(source:string,partial:boolean):string {
  const empty="fn gi_note_missing_leaf(leafIndex:u32) {}";
  if(!partial)return source.includes(empty)?source:source+"\n"+empty+"\n";
  source=source.replace(empty,"");
  const pattern=/((?:@\w+\([^)]*\)\s*)*)var<storage,\s*(read|read_write)>\s+(\w+)\s*:\s*array<GiCwbvh8Leaf>\s*;/g;
  const matches=[...source.matchAll(pattern)];
  if(matches.length!==1)throw new Error("Partial exact query requires one leaf binding");
  const [declaration,attributes,_,name]=matches[0]!;
  const prefix="struct GiMissingLeafBuffer { feedback: array<atomic<u32>,2049>, leaves: array<GiCwbvh8Leaf> }";
  // Only the immutable leaf binding changes access mode/layout. Normal records
  // still use regular typed loads; no atomic toll on ordinary traversal.
  const marker="EE_PARTIAL_QUERY_LEAF_DECLARATION";
  const replaced=source.replace(declaration,marker).replace(new RegExp("\\b"+name+"\\b","g"),name+".leaves")
    .replace(marker,prefix+"\n"+attributes+"var<storage, read_write> "+name+": GiMissingLeafBuffer;");
  return replaced+"\nfn gi_note_missing_leaf(leafIndex:u32){let w=leafIndex>>5u;if w<2048u{atomicOr(&"+name+".feedback[w],1u<<(leafIndex&31u));}else{atomicAdd(&"+name+".feedback[2048u],1u);}}\n";
}
