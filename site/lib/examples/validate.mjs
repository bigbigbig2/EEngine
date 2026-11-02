/** Pure content contract shared by the build and small independent tests. */
export function validateRegistry(examples, presentation, copies, media) {
  const ids = new Set();
  for (const example of examples) {
    if (ids.has(example.id)) throw new Error(`Duplicate example ID: ${example.id}`);
    ids.add(example.id);
  }
  const referenced = new Set([
    ...presentation.featured,
    ...presentation.hidden,
    ...presentation.order,
    ...Object.values(presentation.categories).flat()
  ]);
  for (const id of referenced) {
    if (!ids.has(id)) throw new Error(`Unknown gallery example: ${id}`);
  }
  for (const [locale, copy] of Object.entries(copies)) {
    for (const id of ids) {
      if (!copy[id]?.title?.trim() || !copy[id]?.description?.trim()) {
        throw new Error(`Missing localized example copy: ${locale}/${id}`);
      }
    }
  }
  for (const id of presentation.featured) {
    if (presentation.hidden.includes(id)) throw new Error(`Featured example is hidden: ${id}`);
    if (!media[id]?.poster) throw new Error(`Featured example needs a poster: ${id}`);
  }
  for (const [id, item] of Object.entries(media)) {
    if (!ids.has(id)) throw new Error(`Unknown media example: ${id}`);
    if (
      !item.poster.startsWith(`/media/examples/${id}/`) ||
      item.poster.includes("..") ||
      !item.sourceSha256 ||
      !item.rights
    ) {
      throw new Error(`Invalid media provenance/path: ${id}`);
    }
  }
}
