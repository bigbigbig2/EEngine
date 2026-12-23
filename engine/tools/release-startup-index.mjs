import { openOegPackV7 } from "../.test-dist/assets/OegPackV7.js";
import { readInstanceProduct } from "../.test-dist/assets/InstanceProduct.js";
import { readImageTextureDirectory } from "../.test-dist/assets/ImageTextureProduct.js";
import { MemoryRangeReadablePackV6 } from "../.test-dist/assets/OegPackV6.js";
import { ImageTexturePages } from "../.test-dist/assets/ImageTexturePages.js";

export async function buildReleaseStartupIndex(sceneId, read) {
  const products = new Map();
  const json = async (id) => {
    if (!products.has(id)) products.set(id, JSON.parse(await read(id)));
    return products.get(id);
  };
  const scene = await json(sceneId);
  const material = await json(scene.material);
  const models = new Map();
  const cells = [];
  const metadata = new Set([sceneId, scene.material, ...scene.cellPages]);
  const spatial = new Map();
  const preparedGeometry = new Set();
  const preparedImages = new Set();
  const packs = new Map();
  const imageInputs = new Map();
  const modelPayloads = new Array(scene.models.length);
  for (const page of scene.cellPages) {
    for (const entry of await json(page)) {
      const cell = await json(entry.blob);
      metadata.add(entry.blob);
      const blocks = [];
      for (const [index, block] of cell.blocks.entries()) {
        const modelId = scene.models[block.model];
        let model = models.get(modelId);
        if (!model) {
          model = await json(modelId);
          models.set(modelId, model);
        }
        const geometry = await json(model.geometry);
        if (!preparedGeometry.has(model.geometry)) {
          const pack = await openOegPackV7(
            new MemoryRangeReadablePackV6(await read(geometry.metadata, 64 * 1024 ** 2)),
          );
          packs.set(model.geometry, pack);
          for (const page of pack.bootstrapPageIds) metadata.add(geometry.pages[page].geometry);
          preparedGeometry.add(model.geometry);
        }
        const images = new Set(
          model.materials.flatMap((slot) => {
            const instance = material.instances[slot];
            return material.bindings[instance.bindings].flatMap((binding) =>
              binding.image ? [binding.image] : [],
            );
          }),
        );
        const dependencies = [entry.blob, block.blob, modelId, model.geometry, geometry.metadata, ...images];
        for (const image of images) {
          if (preparedImages.has(image)) continue;
          const directory = readImageTextureDirectory(await read(image));
          const pages = new ImageTexturePages(directory);
          const inputs = new Set();
          for (const item of directory.items) {
            if (directory.planes[item.plane].mode === "resident") inputs.add(item.sha256);
          }
          for (let plane = 0; plane < directory.planes.length; plane++) {
            if (
              directory.planes[plane].mode !== "virtual" ||
              directory.planes[plane].constants.every((value) => value !== null)
            )
              continue;
            for (const level of pages.tail(plane).levels) {
              for (const owner of level.page.owners) inputs.add(directory.items[owner].sha256);
            }
          }
          imageInputs.set(image, [...inputs]);
          for (const id of inputs) metadata.add(id);
          preparedImages.add(image);
        }
        if (!modelPayloads[block.model]) {
          const pack = packs.get(model.geometry);
          const pages = new Set();
          for (const domain of model.domains) {
            const asset = pack.assets[domain.asset];
            for (
              let at = asset.bootstrapPageBegin;
              at < asset.bootstrapPageBegin + asset.bootstrapPageCount;
              at++
            ) {
              pages.add(geometry.pages[pack.bootstrapPageIds[at]].geometry);
            }
          }
          modelPayloads[block.model] = [
            ...new Set([...pages, ...[...images].flatMap((image) => imageInputs.get(image))]),
          ];
        }
        for (const id of dependencies) metadata.add(id);
        metadata.add(block.blob);
        const input = readInstanceProduct(await read(block.blob));
        if (input.ids.length !== block.count) throw new Error("Startup instance count mismatch");
        const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        for (let row = 0; row < input.ids.length; row++) {
          const matrix = input.matrices.subarray(row * 16, row * 16 + 16);
          for (const domain of model.domains) {
            const sphere = domain.boundsSphere;
            if (!sphere) throw new Error("Startup index requires cooked model bounds");
            for (let axis = 0; axis < 3; axis++) {
              const center =
                matrix[axis] * sphere[0] +
                matrix[4 + axis] * sphere[1] +
                matrix[8 + axis] * sphere[2] +
                matrix[12 + axis];
              const radius = sphere[3] * Math.hypot(matrix[axis], matrix[4 + axis], matrix[8 + axis]);
              const padding = (Math.abs(center) + radius + 1) * 2 ** -20;
              bounds[axis] = Math.min(bounds[axis], center - radius - padding);
              bounds[axis + 3] = Math.max(bounds[axis + 3], center + radius + padding);
            }
          }
        }
        blocks.push({ index, model: block.model, bounds, dependencies });
        const center = [0, 1, 2].map((axis) => Math.floor((bounds[axis] + bounds[axis + 3]) / 32)).join(",");
        for (const id of [modelId, model.geometry, geometry.metadata, ...images, block.blob]) {
          if (!spatial.has(id)) spatial.set(id, center);
        }
      }
      cells.push({ ...entry, blocks });
    }
  }
  // Standalone material/image releases (0 geometry cells) still index every scene
  // image directory and resident/virtual-tail payload so startup avoids per-prefix locator RTTs.
  for (const image of scene.images ?? []) {
    if (preparedImages.has(image)) continue;
    metadata.add(image);
    const directory = readImageTextureDirectory(await read(image));
    const pages = new ImageTexturePages(directory);
    const promotedSmallBc =
      directory.width <= 1024 &&
      directory.height <= 1024 &&
      directory.items.length > 0 &&
      directory.items.every((item) => item.kind === "bc-page");
    for (const item of directory.items) {
      if (directory.planes[item.plane].mode === "resident" || promotedSmallBc) {
        metadata.add(item.sha256);
      }
    }
    for (let plane = 0; plane < directory.planes.length; plane++) {
      if (
        directory.planes[plane].mode !== "virtual" ||
        directory.planes[plane].constants.every((value) => value !== null)
      )
        continue;
      for (const level of pages.tail(plane).levels) {
        for (const owner of level.page.owners) metadata.add(directory.items[owner].sha256);
      }
    }
    preparedImages.add(image);
  }
  return {
    index: {
      schema: "eengine-release-startup-v1",
      scene: sceneId,
      cells,
      modelPayloads: Array.from(modelPayloads, (payloads) => payloads ?? []),
    },
    metadata,
    spatial,
  };
}
