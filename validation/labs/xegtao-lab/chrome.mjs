// Complete V3 production-host observations replace retired Denoise/Temporal-V2 replay.
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
const root = fileURLToPath(new URL("../../../", import.meta.url));
let server;
try {
  if (!process.env.EENGINE_AO_HOST_URL) {
    const loaded = await loadConfigFromFile(
      { command: "serve", mode: "development" },
      resolve(root, "examples/vite.config.ts")
    );
    server = await createServer({
      ...loaded.config,
      configFile: false,
      server: {
        ...loaded.config.server,
        host: "127.0.0.1",
        port: 5187,
        strictPort: false,
        open: false,
        hmr: false,
        watch: null
      }
    });
    await server.listen();
    process.env.EENGINE_AO_HOST_URL = `http://127.0.0.1:${server.httpServer.address().port}`;
  }
  await import("../../tools/xegtao-v3-inspect.mjs");
} finally {
  if (server) {
    const closing = server.close();
    server.httpServer.closeAllConnections();
    await closing;
  }
}
