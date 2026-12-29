import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const read=p=>readFileSync(new URL('../../src/'+p,import.meta.url),'utf8');
test('ordinary world/screen/secondary current source owns no SDF allocation, binding, query or readiness',()=>{
 const world=read('render/gi/GiSurfaceCache.ts'),screen=read('render/gi/GiScreenProbes.ts'),renderer=read('render/gi/GiRenderer.ts');
 assert.doesNotMatch(world,/input\.worldSdf|worldTraceGroup|broadProgram\.(indirect|commit)/);
 assert.doesNotMatch(screen,/sdfWorldTracePipeline|input\.worldSdf/);
 assert.match(renderer,/this.worldSdfRequested=input.fogSpatialFieldRequested===true\|\|this.oracleEncodeHook!==null/);
 assert.match(renderer,/if\(!this.worldSdfRequested&&this.worldSdf\).*this.retireAfterNextSubmit/);
 const secondary=renderer.slice(renderer.indexOf('get reflectionWorldFallback'),renderer.indexOf('Test-only oracle hook setter'));
 assert.doesNotMatch(secondary,/worldSdf/);
 const readiness=renderer.slice(renderer.indexOf('const worldReady ='),renderer.indexOf('let active = false'));
 assert.doesNotMatch(readiness,/worldSdf/);
 assert.match(read('render/program/FrameProgramLowering.ts'),/fogSpatial=f.fog.froxelEnabled\?f.gi\?\.owner.currentFogSpatialField/);
 assert.match(read('render/pipeline/RendererCore.ts'),/fogSpatialFieldRequested:froxelFogActive/);
});

test('actual far weather uses the same completed birth scratch and true exact geometry, not dry substitution or old SDF',()=>{
 const owner=read('render/gi/GiSurfaceCache.ts'),weather=read('shaders/native/native_surface_weather.ts'),query=read('shaders/gi/gi_weather_roof_query.ts'),birth=read('shaders/gi/gi_surface_cache.ts');
 assert.match(owner,/this.exactTrace.trace\(command,input.query,input.materials,b.rays,b.hits,count,undefined,"GI weather roof"/);
 assert.match(query,/roof\[i\]=select\(select\(-1.0,0.0,kind==1u\),1.0,kind==0u\)/);
 assert.match(query,/NoSurfaceWeather/);assert.match(query,/3.402823466e38/);
 assert.match(weather,/if roof_exposure<0.0\{out.qualified=false;return out;\}/);
 assert.match(birth,/if !weathered.qualified/);
 assert.doesNotMatch(weather,/gi_world_trace_occluded\(/);
});
