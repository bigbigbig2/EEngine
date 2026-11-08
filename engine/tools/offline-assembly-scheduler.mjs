import os from "node:os";

/** Ordered results, bounded Native commit reservations, fail-and-drain cancellation. */
export async function scheduleOfflineAssembly(items, options, build) {
  const { concurrency, memoryBudget, signal, weight, onWait } = options;
  const systemReserveBytes = options.systemReserveBytes ?? Math.floor(os.totalmem() * 0.18);
  if (!Number.isSafeInteger(systemReserveBytes) || systemReserveBytes < 0)
    throw new Error("Invalid assembly system memory reserve");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 13 ||
      !Number.isSafeInteger(memoryBudget) || memoryBudget < 1)
    throw new Error("Invalid assembly concurrency/memory budget");
  const queue = items.map((item, index) => ({ item, index, bytes: weight(item) }));
  if (queue.some(job => !Number.isSafeInteger(job.bytes) || job.bytes < 1 || job.bytes > memoryBudget))
    throw new Error("Assembly job exceeds the declared commit budget");
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const results = new Array(items.length), active = new Set();
  let reserved = 0, failure, idleSince;
  while (queue.length || active.size) {
    combined.throwIfAborted();
    let admitted = false;
    while (active.size < concurrency && queue.length) {
      // System usage includes live tasks. Retaining their full reservations is
      // intentionally conservative and needs no per-process WMI polling.
      const available = Math.max(0, Math.floor(os.freemem() - systemReserveBytes) - reserved);
      const index = queue.findIndex(job => reserved + job.bytes <= memoryBudget && job.bytes <= available);
      if (index < 0) break;
      const job = queue.splice(index, 1)[0];
      reserved += job.bytes;
      admitted = true;
      let promise;
      promise = Promise.resolve().then(() => build(job.item, job.index, combined, job.bytes))
        .then(result => { results[job.index] = result; })
        .catch(error => { failure ??= error; controller.abort(error); })
        .finally(() => { reserved -= job.bytes; active.delete(promise); });
      active.add(promise);
    }
    if (active.size) {
      idleSince = undefined;
      await Promise.race(active);
      if (failure || combined.aborted) {
        await Promise.allSettled(active);
        throw failure ?? combined.reason;
      }
    } else if (queue.length && !admitted) {
      idleSince ??= Date.now();
      onWait?.({ stage: "waiting-memory", requiredBytes: Math.min(...queue.map(job => job.bytes)),
        freeBytes: os.freemem(), reservedBytes: reserved });
      if (Date.now() - idleSince > 120000) throw new Error("Assembly memory admission unavailable for 120 seconds");
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  return results;
}

export function offlineAssemblyCommit(group, limit) {
  const MiB = 1024 ** 2;
  const observed = group.reduce((sum, domain) => {
    const peak = domain.lod.value.peakWorkingBytes;
    if (!Number.isSafeInteger(peak) || peak < 0) throw new Error("Invalid prepared Native peak memory evidence");
    return sum + peak + domain.lodBlob.bytes;
  }, 0);
  return Math.min(limit, Math.max(512 * MiB, Math.ceil(observed * 1.25 / (256 * MiB)) * 256 * MiB));
}

/** Bounded useful work: every pilot result is retained for this same assembly. */
export async function pilotOfflineAssembly(items, options, run) {
  const { maxInputBytes, maxMs, signal, cost, onProgress } = options;
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || !Number.isInteger(maxMs) || maxMs < 1)
    throw new Error("Invalid assembly pilot budget");
  const eligible = items.map((item,index) => ({ index, bytes: cost(item) }))
    .filter(item => item.bytes > 0 && item.bytes <= maxInputBytes / 4).sort((a,b)=>a.bytes-b.bytes || a.index-b.index);
  if (eligible.length < 4) return { concurrency: 1, profiles: [], results: new Map(), reason: "insufficient bounded pilot groups" };
  const start = Math.max(0,Math.floor(eligible.length/2)-2), chosen = eligible.slice(start,start+4);
  const subsets = [[chosen[0],chosen[3]],[chosen[1],chosen[2]]];
  const deadline = AbortSignal.timeout(maxMs);
  const combined = signal ? AbortSignal.any([signal,deadline]) : deadline;
  const profiles=[], results=new Map();
  for (const [index,subset] of subsets.entries()) {
    const concurrency=index+1, bytes=subset.reduce((sum,item)=>sum+item.bytes,0), begun=performance.now();
    onProgress?.({ phase:"assembly-pilot",stage:"start",concurrency,inputBytes:bytes,maxInputBytes,maxMs });
    const actions=await run(subset.map(item=>item.index),concurrency,combined);
    const wallMs=performance.now()-begun;
    actions.forEach((action,i)=>results.set(subset[i].index,action));
    const profile={concurrency,inputBytes:bytes,wallMs,bytesPerSecond:bytes/(wallMs/1000),
      reused:actions.filter(action=>action.reused).length};
    profiles.push(profile);onProgress?.({phase:"assembly-pilot",stage:"complete",...profile});
  }
  // Cached groups cannot qualify a cold-work comparison. A small observed win
  // also does not justify extra HDD queue pressure on the production run.
  const qualified=profiles.every(profile=>profile.reused===0);
  const concurrency=qualified && profiles[1].bytesPerSecond > profiles[0].bytesPerSecond*1.10 ? 2 : 1;
  return {concurrency,profiles,results,qualified,inputBytes:chosen.reduce((sum,item)=>sum+item.bytes,0)};
}
