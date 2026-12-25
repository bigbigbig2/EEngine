import {runR301WeakLightGpuOracle} from './p1-refl-hit-light-gpu.mjs';
import {runR030AuthoredSkyInputGpu} from './r030-authored-sky-input-gpu.mjs';
/** Single R3 source product invocation, sequential on one GPU. */
export async function runR301PhysicalLightGpuOracle(){
 const directAndHistory=await runR301WeakLightGpuOracle();
 const authoredDirectWorld=await runR030AuthoredSkyInputGpu();
 return {passed:directAndHistory.passed!==false&&authoredDirectWorld.passed!==false,directAndHistory,authoredDirectWorld};
}
