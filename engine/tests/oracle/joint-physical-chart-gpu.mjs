import {armCaptureOverrides,clearCaptureOverrides} from '../../.test-dist/devtools/CaptureOverrides.js';
import {runJointNativePacketsGpu} from './joint-native-packets-gpu.mjs';
import {runJointPhysicalChartObserverGpu} from './joint-physical-chart-observer-gpu.mjs';
import {runJointPhysicalChartConsumerGpu} from './joint-physical-chart-consumer-gpu.mjs';
export async function runJointPhysicalChartGpu(device){
 const nativePackets=await runJointNativePacketsGpu(device);
 const observer=await runJointPhysicalChartObserverGpu(device);
 armCaptureOverrides(["candidate.transport-physical-chart"]);
 let consumer;try{consumer=await runJointPhysicalChartConsumerGpu(device,true);}finally{clearCaptureOverrides();}
 return {nativePackets,observer,consumer,correctnessOnly:true};
}
