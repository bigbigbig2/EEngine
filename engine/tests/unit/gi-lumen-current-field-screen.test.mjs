import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read=p=>fs.readFileSync(new URL('../../src/'+p,import.meta.url),'utf8');
const screen=read('shaders/gi/gi_screen_probe.ts');
const owner=read('render/gi/GiScreenProbes.ts');
const primary=read('render/gi/GiSourcePrimary.ts');
const source=read('shaders/gi/gi_source_exact_fallback.ts');

test('screen radiance field may answer only after actual canonical first geometry and before follow-up queries',()=>{
 const boundary=screen.indexOf('if isTransHit{');
 const sourceTag=screen.indexOf('if gi_source_requires_exact_tag(sourceTag)',boundary);
 const field=screen.indexOf('let field=gi_current_lighting_field(',sourceTag);
 const dynamic=screen.indexOf('if isDynamic {',field);
 const wall=screen.indexOf('stepIsWallCheck = true',dynamic);
 assert.ok(boundary>=0&&sourceTag>boundary&&field>sourceTag&&dynamic>field&&wall>dynamic);
 assert.match(screen,/field\.valid&&field\.outgoingValid&&field\.mediumQualified/);
 assert.match(screen,/gi_current_lighting_field\(fieldPoint,hitN,fact\.identity,fact\.geometry/);
 assert.match(screen,/current GI field requires canonical first facts/);
 assert.match(screen,/GI_CURRENT_FIELD_OUTGOING_TAG/);
 assert.match(source,/if hits\[i\]\.surf\.w==\$\{GI_CURRENT_FIELD_OUTGOING_TAG\}u\|\|hits\[i\]\.surf\.w==\$\{GI_CURRENT_FIELD_ENDPOINT_TAG\}u\{return;\}/);
 assert.match(source,/select\(\$\{GI_F90_OUTGOING_TAG\}u,\$\{GI_CURRENT_FIELD_OUTGOING_TAG\}u,estimated\)/);
});
test('cold or unsupported field retains existing per-hit geometry and source fallback',()=>{
 assert.match(owner,/currentLowFrequencyField\(command\)/);
 assert.match(owner,/fieldPrimary\?\?\(sourceEligible&&input\.sourceExact\?/);
 // Both ordinary domains now consume the same typed field. The world
 // endpoint tag is distinct from complete per-ray outgoing radiance;
 // the exact reference still has its own pipeline key and no field bind.
 assert.match(primary,/const key=domain\+\(currentField\?"\/field":""\)/);
 assert.match(primary,/currentField\?\[ro\(6\)\]:\[\]/);
 assert.match(primary,/currentField\?\[ro\(7\)\]:\[\]/);
 assert.match(primary,/query\.hasWindGeometry\|\|query\.hasMissingSubtrees\|\|query\.hasAlphaTestedGeometry/);
 assert.match(screen,/if !rad\.ready \{ gi_probe_ray_samples\[item\.rayIndex\]=gi_probe_pack_unknown_sample\(\);return; \}/);
});
