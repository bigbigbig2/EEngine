import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineSemanticFixture } from "../helpers/offline-semantic-fixture.mjs";
import { cookRangeScene } from "../../tools/cook-range-gltf-scene.mjs";

const geometryOnly = () =>
  offlineSemanticFixture({
    edit(document) {
      document.images = [];
      document.textures = [];
      document.materials = document.materials.map(() => ({}));
    }
  }).glb;

test("LOD domains in a separate CAS root publish the same release; discarding them keeps the assembly CAS", async () => {
  const root = await mkdtemp(join(tmpdir(), "offline-split-cas-"));
  const input = join(root, "source.glb");
  await writeFile(input, geometryOnly());
  const single = await cookRangeScene({ input, output: join(root, "single"), cas: join(root, "cas-single") });
  const split = await cookRangeScene({
    input,
    output: join(root, "split"),
    cas: join(root, "cas-assembly"),
    lodCas: join(root, "cas-lod")
  });
  const releaseId = async (dir) => JSON.parse(await readFile(join(dir, "release.json"), "utf8")).releaseId;
  assert.equal(await releaseId(join(root, "split")), await releaseId(join(root, "single")));
  assert.deepEqual(
    split.jobs.map((job) => job.lodBlob),
    single.jobs.map((job) => job.lodBlob)
  );
  assert.ok(existsSync(join(root, "cas-lod")) && existsSync(join(root, "cas-assembly")));

  // A second cook with the same roots reuses every LOD domain.
  const again = await cookRangeScene({
    input,
    output: join(root, "again"),
    cas: join(root, "cas-assembly"),
    lodCas: join(root, "cas-lod")
  });
  assert.ok(again.jobs.every((job) => job.lodExecutions === 0));

  // Discard: only the LOD root is removed, publication output stays valid.
  const discarded = await cookRangeScene({
    input,
    output: join(root, "discard"),
    cas: join(root, "cas-assembly"),
    lodCas: join(root, "cas-lod"),
    discardLodDomains: true
  });
  assert.equal(discarded.discardedLodStore, join(root, "cas-lod"));
  assert.ok(!existsSync(join(root, "cas-lod")));
  assert.ok((await readdir(join(root, "cas-assembly"))).length > 0);
  assert.equal(await releaseId(join(root, "discard")), await releaseId(join(root, "single")));
  // Without a separate root the option is refused rather than deleting a shared CAS.
  await assert.rejects(
    cookRangeScene({
      input,
      output: join(root, "bad"),
      cas: join(root, "cas-single"),
      discardLodDomains: true
    }),
    /separate lodCas/
  );
});
