/** Real Dawn WGSL compile-only check of corrected current production chain; no C/P. */
import * as refl from '../../.test-dist/shaders/sssr/sssr_intersect.js';
import * as seed from '../../.test-dist/shaders/sssr/refl_hit_light.js';
import * as query from '../../.test-dist/shaders/gi/gi_cwbvh8.js';
import {giMissingLeafFeedbackWgsl} from '../../.test-dist/shaders/gi/gi_missing_leaf_feedback.js';
import * as world from '../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js';
import * as event from '../../.test-dist/shaders/gi/gi_secondary_events.js';
import * as secondary from '../../.test-dist/shaders/gi/gi_forward_secondary.js';
import * as medium from '../../.test-dist/shaders/gi/gi_secondary_medium_segment.js';
import * as caustic from '../../.test-dist/shaders/lighting/refractive_caustics.js';
import * as sun from '../../.test-dist/shaders/lighting/sun_shadow_v2.js';
export async function runJointCorrectedShadersGpu(device) {
  const cases = [
    ['classify', refl.reflClassifyBinHistWgsl()],
    ['repair', refl.reflAdaptiveStratumRepairWgsl()],
    ['prepare-args', refl.reflPrepareWorldArgsWgsl()],
    ['screen-current-seed', seed.reflExactTransportSeedWgsl(true,true)],
    ['shade', refl.reflShadeExactTransportWgsl(true,true,true,false)],
    ['screen-candidate', giMissingLeafFeedbackWgsl(query.giCwbvh8TraceWgsl(true,1,false,16,true,true,true,false,true),true)],
    ['world-source-shade', world.giSurfaceCacheSplitShadeWgsl(true,true)],
    ['event-partition', event.giSecondaryEventPartitionWgsl(true,true,true,true,true)],
    ['direct-complex', secondary.giForwardSecondaryDirectWgsl(true,true,true,true,true,true,true,'complex')],
    ['seed-complex', secondary.giForwardSecondarySeedWgsl(true,true,true,true,true,false,'complex')],
    ['medium-primary', medium.secondaryMediumSegmentWgsl(true,false,true,true,false)],
    ['medium-continuation', medium.secondaryMediumSegmentWgsl(true,false,true,false,false)],
    ['caustic-splat', caustic.refractiveCausticsSplatWgsl(false,false)],
    ['caustic-alpha', caustic.refractiveCausticsTraceAlphaWgsl(false,false)],
    ['caustic-jacobian', caustic.refractiveCausticsJacobianSplatWgsl()],
    ['sun-typed', sun.sunShadowClassifyAndPreMarchWgsl('soft-pcss',true,'smrt',true,true,false,true,true)],
  ];
  const results=[];
  for (const [label,code] of cases) {
    device.pushErrorScope('validation');
    const shader=device.createShaderModule({label:'JointCorrected/'+label,code});
    const info=await shader.getCompilationInfo();
    const errors=info.messages.filter(m=>m.type==='error').map(m=>({line:m.lineNum,column:m.linePos,message:m.message}));
    const scope=await device.popErrorScope();
    if(scope && !errors.length) errors.push({message:scope.message});
    results.push({label,bytes:code.length,errors});
  }
  const failures=results.filter(r=>r.errors.length);
  const report={total:cases.length,passed:cases.length-failures.length,results,failures};
  console.log('JOINT_CORRECTED_SHADERS '+JSON.stringify(report));
  if(failures.length) throw Error('JOINT_CORRECTED_SHADER_FAILURES '+JSON.stringify(failures));
  return report;
}
