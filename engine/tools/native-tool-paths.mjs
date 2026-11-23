import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Locations of the built native tools, shared by each tool's build script and every
 * consumer (the cook, release verification, smoke tools).
 *
 * `EENGINE_NATIVE_TOOL_DIR` runs all of them from one folder outside the repository:
 * same file names, identity manifests (`<tool>.json`) beside them; `stage-native-tools.mjs`
 * copies them there. On Windows a repository folder can carry a sandbox ACL and an
 * inherited Low integrity label; an executable started from inside such a folder is
 * denied access to the repository's own files ("Cannot acquire immutable source
 * lease: 5"), while the same binary started from elsewhere is not. A tool's own
 * override variable still takes precedence over the folder.
 */
export function nativeToolPath(repoRelative, override) {
  if (override && process.env[override]) return resolve(process.env[override]);
  const folder = process.env.EENGINE_NATIVE_TOOL_DIR;
  return folder ? join(resolve(folder), basename(repoRelative)) : resolve(root, repoRelative);
}

/** Repository-relative build outputs of the native tools. */
export const NATIVE_TOOL_OUTPUTS = Object.freeze({
  cooker: ".local/bin/eengine-asset-cooker.exe",
  bcEncoder: ".local/bin/eengine-bc-encoder.exe",
  resampler: ".local/image-resample-build/image-resample.exe"
});

export const NATIVE_BC_ENCODER_PATH = nativeToolPath(NATIVE_TOOL_OUTPUTS.bcEncoder, "EENGINE_NATIVE_BC_ENCODER_OUTPUT");
export const NATIVE_RESAMPLER_PATH = nativeToolPath(NATIVE_TOOL_OUTPUTS.resampler);

/** Repository root of the tool outputs (staging reads the in-repository builds). */
export const NATIVE_TOOL_ROOT = root;
