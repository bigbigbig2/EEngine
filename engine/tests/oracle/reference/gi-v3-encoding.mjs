/** Opt-in host measurements on the real encoder. Counts run separately from timing. */
export function countGiEncoding(command, encode) {
  const encoder = command.gpu_encoder;
  const begin = encoder.beginComputePass;
  const copy = encoder.copyBufferToBuffer;
  const clear = encoder.clearBuffer;
  const counts = { passes: 0, direct: 0, indirect: 0, copies: 0, copyBytes: 0, clears: 0 };
  encoder.beginComputePass = function (...args) {
    counts.passes++;
    const pass = begin.apply(this, args);
    const direct = pass.dispatchWorkgroups;
    const indirect = pass.dispatchWorkgroupsIndirect;
    pass.dispatchWorkgroups = function (...args) {
      counts.direct++;
      return direct.apply(this, args);
    };
    pass.dispatchWorkgroupsIndirect = function (...args) {
      counts.indirect++;
      return indirect.apply(this, args);
    };
    return pass;
  };
  encoder.copyBufferToBuffer = function (...args) {
    counts.copies++;
    counts.copyBytes += args[4] ?? Math.min(args[0].size - args[1], args[2].size - args[3]);
    return copy.apply(this, args);
  };
  encoder.clearBuffer = function (...args) {
    counts.clears++;
    return clear.apply(this, args);
  };
  try {
    encode();
    return counts;
  } finally {
    encoder.beginComputePass = begin;
    encoder.copyBufferToBuffer = copy;
    encoder.clearBuffer = clear;
  }
}
