import { zstdCompressSync, constants } from "node:zlib";

/** Same exact R8/single-frame contract as geometry. Effort is offline only;
 * selection includes frame headers and never grows a raw owner. */
export function encodeExactMask(input) {
  if (!input.length || input.length > 512 * 1024) throw new RangeError("Exact mask owner capacity exceeded");
  let selected = { codec: "raw", bytes: input };
  const candidates = [{ codec: "raw", bytes: input.length }];
  for (const level of [9, 15, 19]) {
    const bytes = zstdCompressSync(input, {
      params: {
        [constants.ZSTD_c_compressionLevel]: level,
        [constants.ZSTD_c_checksumFlag]: 1,
        [constants.ZSTD_c_contentSizeFlag]: 1,
        [constants.ZSTD_c_dictIDFlag]: 0,
        [constants.ZSTD_c_windowLog]: 19
      }
    });
    candidates.push({ codec: "zstd", level, bytes: bytes.length });
    if (bytes.length < selected.bytes.length) selected = { codec: "zstd", bytes };
  }
  return { ...selected, candidates };
}
