export function installGpuCollector({mode='live',counters=false}){
 const h=window.rendererDevTools,r=h.inspectRenderer(),rt=r.devtools,p=window.perfProbe;
 if(counters){const p=h.inspectRenderer().devtoolsPort;p.control.profile('work');p.control.mode('live');}
 else h.select({enabled:true,timestampEveryAttempts:1});
 p.gpuFrames=[];p.gpuSeen=new Set();p.gpuTopologies={};p.gpuConfigs={};let active=true;
 const collect=()=>{for(const row of rt.frameOverviews(Math.min(120,rt.capacities.frameSlots))){if(p.gpuSeen.has(row.key.attemptSerial)||(row.open||row.pending>0))continue;const f=rt.snapshot(row.key);if(!f)continue;p.gpuSeen.add(row.key.attemptSerial);if(f.context.topologyId!=null)p.gpuTopologies[f.context.topologyId]=rt.topology(f.context.topologyId);for(const timing of f.timings)if(timing.topologyId!=null)p.gpuTopologies[timing.topologyId]=rt.topology(timing.topologyId);if(f.context.configRevision!=null)p.gpuConfigs[f.context.configRevision]=rt.configuration(f.context.configRevision);p.gpuFrames.push(f);}};
 const timer=setInterval(()=>{if(active)collect()},500);
 p.stopGpu=()=>{active=false;clearInterval(timer);collect();return {frames:p.gpuFrames,topologies:p.gpuTopologies,configurations:p.gpuConfigs,catalog:{scopes:rt.catalog.scopes,metrics:rt.catalog.metrics},status:h.status()};};
 return h.status();
}
