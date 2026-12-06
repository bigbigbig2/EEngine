import { readFileSync } from "node:fs";
import { join } from "node:path";

const cache = new Map<string, string>();

/**
 * Reads a static vector SVG diagram from `public/` at build/SSR time so it renders
 * inline inside VectorCanvas (sharp at arbitrary zoom and visible even with JS off).
 */
export function loadDiagramSvg(publicPath: string): string {
  const cached = cache.get(publicPath);
  if (cached) return cached;
  const rel = publicPath.replace(/^\/+/, "");
  const fullPath = join(process.cwd(), "public", rel);
  const raw = readFileSync(fullPath, "utf8");
  const markup = raw.replace(/^\s*<\?xml[^>]*\?>\s*/i, "").trim();
  cache.set(publicPath, markup);
  return markup;
}
