import { readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createOfflineEvaluator } from "../../tools/extreme-web-asset/evaluation-host.mjs";
import { donorRelativeAccept } from "../../tools/extreme-web-asset/search.mjs";
import { contentHash } from "../../tools/asset-compiler-store.mjs";
import { readImageTextureDirectory } from "../../.test-dist/assets/ImageTextureProduct.js";

// Reuse authenticated full-domain GPU metric receipts. Their per-mip vectors
// qualify exactly the disjoint union; cold delivery is measured separately.
const root = resolve(".local/extreme-web-asset/p2-image-transport"),
  results = [];
const evaluator = await createOfflineEvaluator();
try {
  for (const name of process.argv.slice(2)) {
    const path = join(root, name),
      directory = await readFile(join(path, "directory.json"));
    const product = { directory: readImageTextureDirectory(directory), bytes: directory };
    const receipt = JSON.parse(
      await readFile(
        join(root, `results-${name}${name === "dungeon-metallic-roughness" ? "" : "-bc-zstd"}.json`)
      )
    );
    const fixture = receipt.results[0],
      direct = fixture.candidates.find((candidate) => candidate.codec === "bc-zstd");
    const manifest = await readFile(join(path, "bc-zstd.json"));
    if (
      fixture.donor.inputHash !== contentHash(directory) ||
      direct.evaluation.inputHash !== contentHash(manifest)
    )
      throw new Error("Hybrid metric receipts do not match the immutable AVIF/BC products");
    const virtual = product.directory.planes.some((plane) => plane.mode === "virtual");
    const tailMip = virtual
      ? Math.max(0, Math.ceil(Math.log2(Math.max(fixture.width, fixture.height) / 64)))
      : Math.max(0, product.directory.mipCount - 4);
    const perMip = [];
    for (let mip = tailMip; mip < product.directory.mipCount; mip++) {
      const candidate = direct.evaluation.perMip[mip],
        donor = fixture.donor.perMip[mip];
      if (!candidate || !donor) throw new Error("Missing full-domain per-mip metric qualification");
      perMip.push({ mip, high: donorRelativeAccept(candidate, donor, product.directory.logicalSemantic) });
    }
    const result = {
      name,
      tailMip,
      perMip,
      high: perMip.every((mip) => mip.high),
      avifBytes: fixture.avifBytes,
      encodedBytes:
        direct.ownerCosts
          .filter((owner) => owner.mip >= tailMip)
          .reduce((sum, owner) => sum + owner.encodedBytes, 0) +
        product.directory.items
          .filter((item) => item.mip < tailMip)
          .reduce((sum, item) => sum + item.bytes, 0),
      delivery: await evaluator.deliveryHybrid({
        product,
        directory: path,
        candidateBlocks: "bc-zstd.json",
        tailMip
      }),
      note: "All protected VT tail levels <=64 included; every level compared against the measured final-GPU AVIF donor, no aggregate-error masking. Transport bytes exclude directory/module; independent pages are not the production one-slot packed tail."
    };
    results.push(result);
    await writeFile(join(root, "hybrid-delivery-final.json"), JSON.stringify(results, null, 2) + "\n");
    console.log(JSON.stringify(result));
  }
} finally {
  await evaluator.close();
}
