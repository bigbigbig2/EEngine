import type { CaptureDocument, CapturedFrame, CapturedTiming } from "./CaptureSchema.js";
import { frameKeyString } from "./FrameIdentity.js";
import { validateCaptureDocument, type CaptureParseLimits } from "./CaptureValidation.js";

export interface CaptureTraceFile {
  readonly fileName: string;
  readonly clockDomain: string;
  /** Cold streaming JSON. Keep the source artifact unchanged until iteration completes. */
  chunks(): Iterable<string>;
}
interface TraceEvent {
  name: string;
  ph: "M" | "X";
  pid: number;
  tid: number;
  ts?: number;
  dur?: number;
  cat?: string;
  args: object;
}

/** Format reference: Perfetto v50.1 JSON X/M events. No calibration, flows or invented GPU gaps. */
export function exportCaptureTraces(
  document: CaptureDocument,
  limits: Partial<CaptureParseLimits> = {}
): readonly CaptureTraceFile[] {
  validateCaptureDocument(document, limits);
  const scopes = new Map(document.catalogs.scopes.map((scope) => [scope.id, scope]));
  const gpuDomains = new Map<string, { epoch: number; domain: string; origin: bigint }>();
  for (const frame of document.frames) {
    for (const timing of frame.timings) {
      if (
        scopes.get(timing.scopeId)!.domain !== "gpu" ||
        timing.status !== "available" ||
        timing.rawStartNs === null
      ) {
        continue;
      }
      const key = JSON.stringify([frame.key.deviceEpoch, timing.clockDomain]);
      const origin = BigInt(timing.rawStartNs),
        previous = gpuDomains.get(key);
      if (!previous || origin < previous.origin) {
        gpuDomains.set(key, { epoch: frame.key.deviceEpoch, domain: timing.clockDomain, origin });
      }
    }
  }
  const argsFor = (frame: CapturedFrame, timing?: CapturedTiming) => ({
    frameKey: frameKeyString(frame.key),
    submissionSerial: frame.context.submissionSerial,
    outcome: frame.outcome,
    finalization: frame.finalization,
    ...(timing
      ? {
          passId: timing.passId,
          topologyId: timing.topologyId,
          occurrence: timing.occurrence,
          parentTimingIndex: timing.parentTimingIndex,
          rawStartNs: timing.rawStartNs,
          rawEndNs: timing.rawEndNs
        }
      : {})
  });
  let cpuOrigin = document.capture.beginHostMs;
  for (const job of document.jobs) {
    if (job.startedAtHostMs !== null) {
      cpuOrigin = Math.min(cpuOrigin, job.startedAtHostMs);
    }
  }
  const files: CaptureTraceFile[] = [
    {
      fileName: "eengine-cpu.trace.json",
      clockDomain: document.session.cpuClock,
      chunks: () =>
        serialize(document.session.cpuClock, String(cpuOrigin), function* () {
          yield metadata("process_name", 0, { name: "EEngine CPU / host observations" });
          yield metadata("thread_name", 1, { name: "Attempt host wall (includes suspension; not CPU busy)" });
          yield metadata("thread_name", 2, { name: "Host scopes (inclusive; inspect scope coverage)" });
          for (const frame of document.frames) {
            if (frame.cpuEndMs !== null) {
              yield {
                name: "Attempt " + frame.key.attemptSerial,
                ph: "X",
                cat: "host-attempt-wall-not-cpu-busy",
                pid: 1,
                tid: 1,
                ts: (frame.cpuBeginMs - cpuOrigin) * 1000,
                dur: (frame.cpuEndMs - frame.cpuBeginMs) * 1000,
                args: argsFor(frame)
              };
            }
            for (const timing of frame.timings) {
              const scope = scopes.get(timing.scopeId)!;
              if (
                scope.domain === "cpu" &&
                timing.status === "available" &&
                timing.startMs !== null &&
                timing.durationMs !== null
              ) {
                yield {
                  name: scope.name,
                  ph: "X",
                  cat: scope.role,
                  pid: 1,
                  tid: 2,
                  ts: (timing.startMs - cpuOrigin) * 1000,
                  dur: timing.durationMs * 1000,
                  args: argsFor(frame, timing)
                };
              }
            }
          }
          for (const [index, job] of document.jobs.entries()) {
            if (job.startedAtHostMs !== null && job.endedAtHostMs !== null) {
              yield metadata("thread_name", 10 + index, {
                name: job.owner + " / " + job.kind + " (async wall)"
              });
              yield {
                name: job.kind,
                ph: "X",
                cat: "async-wall-not-cpu-busy",
                pid: 1,
                tid: 10 + index,
                ts: (job.startedAtHostMs - cpuOrigin) * 1000,
                dur: (job.endedAtHostMs - job.startedAtHostMs) * 1000,
                args: {
                  id: job.id,
                  state: job.state,
                  reason: job.reason,
                  queuedAtHostMs: job.queuedAtHostMs,
                  sourceFrame: job.sourceFrame
                }
              };
            }
          }
        })
    }
  ];
  for (const [index, domain] of [...gpuDomains.values()].entries()) {
    files.push({
      fileName: "eengine-gpu-" + index + "-epoch-" + domain.epoch + ".trace.json",
      clockDomain: domain.domain,
      chunks: () =>
        serialize(domain.domain, domain.origin.toString(), function* () {
          yield metadata("process_name", 0, {
            name: "EEngine GPU epoch " + domain.epoch + " / " + domain.domain + " (uncalibrated)"
          });
          yield metadata("thread_name", 1, {
            name: "Native GPU scopes / inclusive; do not sum parent and child"
          });
          for (const frame of document.frames) {
            if (frame.key.deviceEpoch !== domain.epoch) {
              continue;
            }
            for (const timing of frame.timings) {
              const scope = scopes.get(timing.scopeId)!;
              if (
                scope.domain !== "gpu" ||
                timing.clockDomain !== domain.domain ||
                timing.status !== "available" ||
                timing.rawStartNs === null ||
                timing.rawEndNs === null
              ) {
                continue;
              }
              const start = BigInt(timing.rawStartNs) - domain.origin;
              const duration = BigInt(timing.rawEndNs) - BigInt(timing.rawStartNs);
              if (
                start < 0n ||
                start > BigInt(Number.MAX_SAFE_INTEGER) ||
                duration > BigInt(Number.MAX_SAFE_INTEGER)
              ) {
                throw new RangeError("GPU trace relative ns exceed exact numeric range");
              }
              yield {
                name: scope.name,
                ph: "X",
                cat: scope.role,
                pid: 1,
                tid: 1,
                ts: Number(start) / 1000,
                dur: Number(duration) / 1000,
                args: argsFor(frame, timing)
              };
            }
          }
        })
    });
  }
  return files;
}
function metadata(name: string, tid: number, args: object): TraceEvent {
  return { name, ph: "M", pid: 1, tid, args };
}
function* serialize(domain: string, origin: string, events: () => Generator<TraceEvent>): Iterable<string> {
  yield '{"displayTimeUnit":"ms","metadata":' +
    JSON.stringify({
      clockDomain: domain,
      origin,
      cpuGpuClockAligned: false,
      coverage:
        "Available intervals with original clock evidence only. Missing raw GPU pairs are omitted, not reconstructed; inspect canonical Capture for statuses. No flows or cross-file alignment."
    }) +
    ',"traceEvents":[';
  let first = true;
  for (const event of events()) {
    yield (first ? "" : ",") + JSON.stringify(event);
    first = false;
  }
  yield "]}";
}
