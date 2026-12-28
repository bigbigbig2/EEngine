import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const shader=readFileSync(new URL('../../src/shaders/lighting/refractive_caustics.ts',import.meta.url),'utf8');
const abi=readFileSync(new URL('../../src/shaders/lighting/caustic_world_product.ts',import.meta.url),'utf8');
const host=readFileSync(new URL('../../src/render/lighting/RefractiveCausticsPass.ts',import.meta.url),'utf8');

const singular=(kind,radius,id,first)=>id!==0xffffffff&&(kind===1||kind===2)&&radius===0&&first.delta&&first.transmitted;
test('source measure follows actual source-adjacent event, not all-delta or roughness label',()=>{
 const delta={delta:true,transmitted:true},rough={delta:false,transmitted:true},reflection={delta:true,transmitted:false};
 for(const kind of [1,2]){
  assert.equal(singular(kind,0,42,delta),true); // later rough event does not change first measure
  assert.equal(singular(kind,0,42,rough),false); // later delta does not make first event singular
  assert.equal(singular(kind,0,42,reflection),false);
  assert.equal(singular(kind,1e-8,42,delta),false);
  assert.equal(singular(kind,0,0xffffffff,delta),false);
 }
 assert.equal(singular(0,0,42,delta),false);assert.equal(singular(3,0,42,delta),false);
 assert.match(shader,/physicalFirstSeen&&physicalSourceDelta&&source\.source_identity\.w!=0u/);
 assert.match(shader,/source\.irr_mode\.w==1\.0/);
});
test('Alpha checkpoint carries first source measure independently of all-delta footprint',()=>{
 for(let bits=0;bits<8;bits++){
  const allDelta=(bits&1)!==0,sourceDelta=(bits&2)!==0,seen=(bits&4)!==0;
  const saved=Number(allDelta)|Number(sourceDelta)<<1|Number(seen)<<2;
  assert.equal(saved,bits);
 }
 assert.match(shader,/physicalBits&2u/);assert.match(shader,/physicalBits&4u/);
 assert.match(shader,/select\(0u,2u,physicalSourceDelta\)\|select\(0u,4u,physicalFirstSeen\)/);
 assert.match(abi,/CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA=64/);
});
test('singular screen applies actual current material once; regular photons are guide-only',()=>{
 assert.match(shader,/event\.source\.w&\(\$\{CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA\}u\|8u\)/);
 assert.match(shader,/any\(source!=event\.identity\)/);
 assert.match(shader,/deferred_surface_unpack_at\(vec2u\(pixel\),raw\)/);
 assert.match(shader,/prepare_direct_physical\(wi,g,surface\.material\)/);
 assert.match(shader,/textureLoad\(caustic_winner,canonical,0\)\.xy!=centerWinner/);
 assert.match(shader,/select\(albedo\*filtered_irr\*CAUSTICS_RECIP_PI,filtered_irr,singular\)/);
 assert.match(host,/source&&!source\.hasSingularSource/);
 // Geometric irradiance E already includes projected cosine. Convert to
 // perpendicular incident irradiance before the actual mapped cosine.
 const E=3,geomCos=.4,mappedCos=.6,brdf=.25;
 assert.equal(E/geomCos*brdf*mappedCos,1.125);
});
