import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";
const s=readFileSync(new URL("../../src/shaders/atmosphere/fog_analytic_extinction.ts",import.meta.url),"utf8");
const world=readFileSync(new URL("../../src/shaders/atmosphere/fog_world_density.ts",import.meta.url),"utf8");
const sparse=readFileSync(new URL("../../src/shaders/atmosphere/fog_sparse_world_event.ts",import.meta.url),"utf8");
function integral(y,dy,D,b,k){if(k===0)return D;let sum=0;const n=100000,ds=D/n;for(let i=0;i<n;i++)sum+=Math.exp(-k*Math.max(y+dy*(i+.5)*ds-b,0))*ds;return sum;}
const sigma=[.0014,0,.00125];
test("finite receiver-to-source spectral Beer-Lambert and actual infinite solar",()=>{
 const y=-5,dy=.5,base=0,k=.15,second=0.4,base2=12,k2=.07,D=120;
 const H=integral(y,dy,D,base,k)+second*integral(y,dy,D,base2,k2);
 const Hinfinity=(base-y)/dy+1/(k*dy)+second*((base2-y)/dy+1/(k2*dy));
 const finite=sigma.map(v=>Math.exp(-v*H));const solar=sigma.map(v=>Math.exp(-v*Hinfinity));
 assert.equal(finite[1],1);assert.equal(solar[1],1);assert.ok(finite[0]>=solar[0]&&finite[2]>=solar[2]);
 assert.deepEqual(sigma.map(v=>v===0?1:0),[0,1,0]);
 assert.match(s,/if column.infinite\{return vec4f\(select\(vec3f\(0\),vec3f\(1\),sigma==vec3f\(0\)\),1\);\}/);
 assert.match(s,/if !fog_is_enabled\(f\)\{return vec4f\(1.0\);\}/);
 assert.match(s,/return fog_light_analytic_transmittance\(origin,d,0.0,true,f\)/);
});
test("single shared producer and source-local unknown qualification",()=>{
 assert.match(world,/\$\{FOG_ANALYTIC_EXTINCTION_WGSL\}/);assert.doesNotMatch(world,/fn fog_world_layer_integral/);
 assert.doesNotMatch(sparse,/fn fog_sparse_analytic_column/);
 assert.match(s,/f.control_and_counts.y==0u&&max\(f.second_layer_and_noise.y,0.0\)==0.0/);
 assert.doesNotMatch(s,/max_opacity|camera_forward_and_start|grid_dims_and_far/);
 assert.match(s,/atmosphere_transmittance_between\(a,z,env,trans,s\)/);
 assert.match(s,/return vec4f\(gas.rgb\*air.rgb,gas.w\*air.w\)/);
});
