import { GPU_COUNTER_BYTE_SIZE } from "../debug/GpuFrameCounters.js";
import { VIEW_GEOMETRY_CONTROL_OFFSETS as VIEW } from "../gpu/ViewGeometryAbi.js";

/** Only counts with a real producer are exposed. A status bitmask is not an
 * invalid/overflow record count, and selected refs do not prove consumption. */
export const SHADOW_GEOMETRY_HEADER_FIELDS = [
  {
    id: "geometry.shadow.queueAttempted",
    headerOffset: VIEW.selectedClusters
  },
  { id: "geometry.shadow.queueWritten", headerOffset: VIEW.selectedClusters },
  { id: "geometry.shadow.queueConsumed", headerOffset: null },
  { id: "geometry.shadow.queueOverflow", headerOffset: null },
  { id: "geometry.shadow.queueInvalid", headerOffset: null }
] as const;

export const GEOMETRY_SHADOW_SAMPLE_OFFSET = GPU_COUNTER_BYTE_SIZE;
export const GEOMETRY_SAMPLE_BYTES = GEOMETRY_SHADOW_SAMPLE_OFFSET + SHADOW_GEOMETRY_HEADER_FIELDS.length * 4;
export const WEATHER_COUNTER_WORDS = 58;
export const GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE = GEOMETRY_SAMPLE_BYTES + WEATHER_COUNTER_WORDS * 4;
