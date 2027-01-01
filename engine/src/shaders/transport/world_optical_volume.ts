/** Current scene-owned physical volume table. The integer component identity
 * is independent of surface material and retains exact Product generation.
 * Unknown/open/excluded geometry never maps to a fabricated volume.
 */
export const WORLD_OPTICAL_VOLUME_WGSL = /* wgsl */`
fn world_optical_volume_identity(
  words:ptr<storage,array<u32>,read>, serial:u32, ordinal:u32,
  product:u32, generation:u32, primitive:u32
)->vec4u {
  let n=arrayLength(words);
  if n<4u{return vec4u(0u);}
  let count=(*words)[1];
  if (*words)[0]!=serial||(*words)[2]!=n||count>(n-4u)/4u||ordinal>=count{return vec4u(0u);}
  let at=4u+ordinal*4u;
  let offset=(*words)[at+2u];
  let primitives=(*words)[at+3u];
  if (*words)[at]!=product||(*words)[at+1u]!=generation||primitives==0u||
     primitive>=primitives||offset==0u{return vec4u(0u);}
  var component=1u;
  if offset!=0xffffffffu{
    if offset<4u+count*4u||offset>n||primitives>n-offset{return vec4u(0u);}
    component=(*words)[offset+primitive];
    if component==0u{return vec4u(0u);}
  }
  return vec4u(ordinal,component,product,generation);
}
`;
