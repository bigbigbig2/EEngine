import { GPU_COUNTER_BYTE_SIZE } from "../debug/GpuFrameCounters.js";
import { GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS } from "../gpu/GpuMeshletRasterWorkAbi.js";

/** The existing counter ABI stays intact; shadow observations occupy a compact tail. */
export const SHADOW_GEOMETRY_HEADER_FIELDS = [
  {
    id: "geometry.shadow.queueAttempted",
    headerOffset: GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS.attemptedCount
  },
  { id: "geometry.shadow.queueWritten", headerOffset: GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS.writtenCount },
  { id: "geometry.shadow.queueConsumed", headerOffset: GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS.consumedCount },
  { id: "geometry.shadow.queueOverflow", headerOffset: GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS.overflowCount },
  { id: "geometry.shadow.queueInvalid", headerOffset: GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS.invalidCount }
] as const;

export const GEOMETRY_SHADOW_SAMPLE_OFFSET = GPU_COUNTER_BYTE_SIZE;
export const GEOMETRY_SAMPLE_BYTES = GEOMETRY_SHADOW_SAMPLE_OFFSET + SHADOW_GEOMETRY_HEADER_FIELDS.length * 4;
export const WEATHER_COUNTER_WORDS = 58;
export const GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE = GEOMETRY_SAMPLE_BYTES + WEATHER_COUNTER_WORDS * 4;
