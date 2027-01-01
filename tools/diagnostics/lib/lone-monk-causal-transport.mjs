import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {freemem} from 'node:os';

/** One fixed-camera root-cause isolation, not C/P or an equivalent product.
 * No lightingTerms shader, no baseline geometry or material edits. The two
 * product toggles are GI off and authored finite sun off while GI off. */
export async function captureLoneMonkCausalTransport({session,step,pose,captureChannels,outDir,repoRoot,lightweight=false}){
  const check=()=>{if(lightweight)globalThis.gc?.();let free=freemem();if(free<1536*1024**2)throw Error('causal diagnostic host safety stop: '+free);};
  const state=()=>session.page.evaluate(()=>{let e=globalThis.__EENGINE_ECP__,r=e.renderer,p=e.scene.physical_environment;return {view:r.inspectAuditProducts()?.frameIndex,frame:r.frame_count,gi:r.globalIlluminationSettings.enabled,solar:p.solarEnabled,source:p.source,sun:[...p.sunDirectionWorld],irradiance:[...p.sunIrradiance],sky:p.skyLuminanceScale,skyIbl:p.skyIblScale,gpu:r.adapter_info,shadow:r.shadowVisibilityEnabled,deviceLost:r.deviceLost};});
  const original=await state();const rows=[];const root=join(outDir,'causal-transport.json');
  const save=()=>writeFileSync(root,JSON.stringify({qualification:'One fixed camera and current production lighting path; controlled causal toggles are diagnostics, not product quality or performance. Sun-off delta in GI-off includes all solar effects and any altered visibility graph; GI-off delta includes replacement/environment behavior, not guaranteed additive GI term. No lightingTerms variant.',original,rows},null,2));
  const sun=async on=>session.page.evaluate(on=>globalThis.__EENGINE_ECP__.scene.physical_environment.setSolarEnabled(on),on);
  const gi=on=>session.ecp('perf','set_effects',{gi:on});
  const snapshot=async(label,names,settle)=>{
    check();for(let i=0;i<settle;i++){check();await step(i===0,pose,false);}await step(false,pose,true);check();const before=await state();const channels=await captureChannels(session,names,{float32:false});const after=await state();if(before.view!==after.view)throw Error('causal capture mixed actual view '+label);const outputs={};
    for(const [name,c] of Object.entries(channels)){if(!c.available){outputs[name]={available:false,reason:c.reason};continue;}const file=`causal-${label}-${name}.f32`;if(c.data){writeFileSync(join(outDir,file),Buffer.from(c.data.buffer,c.data.byteOffset,c.data.byteLength));}else if(c.words){writeFileSync(join(outDir,file),Buffer.from(c.words.buffer,c.words.byteOffset,c.words.byteLength));}else throw Error('unknown causal channel '+name);outputs[name]={available:true,file,width:c.width,height:c.height,stride:c.stride,colorSpace:c.colorSpace,meta:c.meta};}
    rows.push({label,before,after,outputs});save();console.log('[causal] '+label+' view '+before.view+' captured '+Object.keys(outputs).join(', '));
  };
  try{
    if(original.solar!==true||original.source!=='authored'||!original.gi)throw Error('unexpected current source settings for Lone Monk: '+JSON.stringify(original));
    // Pure capture gate: copy real production sun shadow before aliasing, no terms variant.
    await session.page.evaluate(async root=>{const m=await import('/@fs/'+root.replaceAll('\\','/')+'/engine/src/devtools/LightingTermsCapture.ts');m.setLightingTermsCapture(false);m.setSunShadowAuditCapture(true);},repoRoot);
    await session.ecp('visual','set_capture_taps',{taps:['physical.composite']});
    if(!lightweight) await snapshot('production',['physical_composite','albedo','geo_normal','roughness_metallic','depth_linear','sun_shadow','gi_irradiance','gi_sky_vis'],0);
    else {rows.push({label:"production",note:"ordinary same-session main live_linear.f32 capture precedes this extension"});save();}
    await gi(false);await snapshot('no-gi',lightweight?['physical_composite']:['physical_composite','sun_shadow'],16);
    await sun(false);await snapshot('no-gi-no-sun',['physical_composite'],16);
    // Restoring all original controls is part of the diagnosis; no permanent
    // asset, scene or engine changes. Diagnostic paths are never timed as product.
    await sun(original.solar);await gi(original.gi);if(!lightweight) await snapshot('restored',['physical_composite'],24);
  }finally{
    await sun(original.solar).catch(()=>{});await gi(original.gi).catch(()=>{});
    try{await session.page.evaluate(async root=>{const m=await import('/@fs/'+root.replaceAll('\\','/')+'/engine/src/devtools/LightingTermsCapture.ts');m.setSunShadowAuditCapture(false);},repoRoot);}finally{await session.ecp('visual','clear_capture_taps').catch(()=>{});save();}
  }
}