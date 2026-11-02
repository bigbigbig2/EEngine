import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

/** No engine aliases or implicit copies from ignored local model directories. */
export default {
  poweredByHeader: false,
  devIndicators: false,
  turbopack: { root },
  outputFileTracingRoot: root,
  experimental: { cpus: 2 }
};
