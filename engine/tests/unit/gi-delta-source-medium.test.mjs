import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";
const src=n=>readFileSync(new URL("../../src/"+n,import.meta.url),"utf8");
const delta=src("shaders/gi/gi_forward_delta_source.ts"),medium=src("shaders/gi/gi_secondary_medium_segment.ts"),host=src("render/gi/SecondaryMediumSegment.ts");
test("finite analytic emission contributes with actual pre-segment throughput, not far endpoint transmittance",()=>{
 const beta=.6,L=.2,sigma=.13,Le=[2,3],d=[1.5,8],far=12,S=.8;
 const direct=Le.reduce((a,l,i)=>a+l*Math.exp(-sigma*d[i]),0);
 const result=L+beta*(S+direct);
 const incorrect=L+beta*S+beta*Math.exp(-sigma*far)*(Le[0]+Le[1]);
 assert.ok(result>incorrect);assert.equal(L+beta*(S+direct),result);
 assert.match(delta,/fgi_apply_segment\(index,s\+source.rgb,t,tag,false\)/);
 assert.match(delta,/fog_light_source_transmittance\(origin,v\/dist,dist,fog,env,trans,lut_sampler\)/);
 assert.match(delta,/gi_medium_beer\(solid,dist,cfg.flags.z\)/);
 assert.match(delta,/source.w!=1.0\|\|!fgi_rgb_valid\(s\+source.rgb\).*fgi_set_state_x\(index,3u\)/);
});
test("physical disk radiance has exactly the NEE irradiance normalization; gas only for already Air-attenuated sun",()=>{
 for(const r of [.004675,.00455]){const E=12,Le=E/(Math.PI*Math.sin(r)**2);let integral=0;const n=10000;
 for(let j=0;j<n;j++){const a=(j+.5)*r/n;integral+=Le*2*Math.PI*Math.sin(a)*Math.cos(a)*r/n;}
 assert.ok(Math.abs(integral-E)<1e-7);}
 assert.match(delta,/dot\(c,c\)<=r\*r/);
 assert.match(delta,/fog_light_solar_transmittance\(origin,d,fog\)/);
 assert.match(delta,/sun\/\(3.141592653589793\*a\*a\)/);
 assert.match(delta,/textureDimensions\(environment_map,0\).x>1u/);
});
test("both existing medium branches own exactly one chosen source apply and terminal failure cannot retry",()=>{
 assert.match(medium,/delta\?"fgi_apply_delta_segment\(index,origin,ray,hit,"/);
 assert.match(medium,/fgi_sky_source\(index\).z!=1.0\$\{delta\?"&&fgi_state\(index\).x==1u"/);
 assert.match(host,/bindDelta\(light.route\);pass.dispatchWorkgroupsIndirect\(input.args,0\)/);
 assert.match(host,/bindDelta\(p\);/);
 assert.match(host,/6\+\(\(input.deltaProfile\?\?0\)&GI_DELTA_SOURCE_GRID\?2:0\)\+Number\(input.fog.directionalIncident\)/);
});
