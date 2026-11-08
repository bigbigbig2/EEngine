import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("../../../", import.meta.url));
export const releaseDirectory = resolve(process.env.ZORAH_RELEASE_DIR ?? join(repo, ".local/assets/zorah"));

// Readiness only: the renderer owns model/page demand for the complete scene.
// The cooker independently verifies the release before writing scene-info.
export async function prepareRelease() {
  const [releaseText, infoText] = await Promise.all([
    readFile(join(releaseDirectory, "release.json"), "utf8"),
    readFile(join(releaseDirectory, "scene-info.json"), "utf8")
  ]);
  const release = JSON.parse(releaseText), info = JSON.parse(infoText);
  if (release.releaseId !== info.releaseId || info.source.triangles !== 1627207159 || info.originalNodes !== 16988) {
    throw new Error("Expected an independently verified complete Zorah v2 release. Run npm run cook:zorah.");
  }
  console.log(`Complete Zorah ready: ${info.source.triangles} unique source triangles; ${info.originalNodes} original nodes; ${release.releaseId}`);
  return { release, info };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareRelease();
}
