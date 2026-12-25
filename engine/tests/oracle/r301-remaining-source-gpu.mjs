import {runR301WeakLightGpuOracle} from './p1-refl-hit-light-gpu.mjs';
import {runR301UnboundSourceGiGpuOracle} from './r301-unbound-source-gi-gpu.mjs';
import {runR301GlassCompleteSourceGpuOracle} from './r301-glass-complete-source-gpu.mjs';
/** Remaining physical-source R3 diagnostics: one serial invocation, each actual
 * fixture preserves RED/partial raw and does not prevent collection of the next.
 * Original R030 authored direct/world result is intentionally not repeated. */
export async function runR301RemainingSourceGpuOracle(){
 const cases=[];
 for(const [name,run] of [['weak-and-actual-history',runR301WeakLightGpuOracle],['unbound-static-GI',runR301UnboundSourceGiGpuOracle],['complete-Glass-source-rays',runR301GlassCompleteSourceGpuOracle]]){
  const start=performance.now();try{const result=await run();cases.push({name,passed:result.passed===true,seconds:(performance.now()-start)/1000,result});}catch(error){cases.push({name,passed:false,seconds:(performance.now()-start)/1000,error:String(error)});}
 }
 return {passed:cases.every(x=>x.passed),cases};
}
