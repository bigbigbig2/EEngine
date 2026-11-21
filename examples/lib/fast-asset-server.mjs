// Standalone local asset server for streaming examples (development only).
//
//   node examples/lib/fast-asset-server.mjs --release <dir> [--port 5178] [--h2]
//
// Serves the same routes as the Zorah Vite plugin (release.json, scene-info.json,
// LICENSE.txt, shards/, locators/) from its own process, so range requests do
// not share the Vite event loop with module transforms and file watching.
// Measured in Chrome against the Vite middleware: 30-65% more throughput for the
// same requests. --h2 serves TLS + HTTP/2 (certificate from examples/lib/dev-https.mjs),
// multiplexing range reads over one connection instead of six; the browser must
// trust the certificate or start with --ignore-certificate-errors.
//
// The page loads it cross-origin (example query ?assets=<origin>), so responses
// carry CORS (Range allowed, Content-Range exposed) and CORP for COEP pages.
// Directory routes reject dot segments, backslashes, colons and traversal.
import { createServer } from "node:http";
import { createSecureServer } from "node:http2";
import {
  closeSync,
  fstatSync,
  openSync,
  read as readFd,
  readFileSync,
  realpathSync,
  statSync
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { devHttps } from "./dev-https.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const release = resolve(option("release", process.env.ZORAH_RELEASE_DIR ?? ""));
const port = Number(option("port", "5178"));
const h2 = args.includes("--h2");
const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));
if (!option("release", process.env.ZORAH_RELEASE_DIR))
  throw new Error("--release <dir> or ZORAH_RELEASE_DIR required");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid --port");

const files = new Map([
  ["/__zorah/release.json", resolve(release, "release.json")],
  ["/__zorah/scene-info.json", resolve(release, "scene-info.json")],
  ["/__zorah/LICENSE.txt", resolve(repo, "examples/integrated/zorah-virtual-geometry/SOURCE-LICENSE.txt")]
]);
const roots = new Map([
  ["/__zorah/shards/", realpathSync(resolve(release, "shards"))],
  ["/__zorah/locators/", realpathSync(resolve(release, "locators"))]
]);

/** Immutable shard/locator files keep an open descriptor; Map order is LRU order. */
const MAX_OPEN = 1024;
const open = new Map();
function descriptor(path) {
  let entry = open.get(path);
  if (entry) {
    open.delete(path);
  } else {
    const real = realpathSync(path);
    const root = [...roots.values()].find((candidate) => !relative(candidate, real).startsWith(".."));
    if (!root || isAbsolute(relative(root, real)))
      throw Object.assign(new Error("outside mount"), { status: 403 });
    const fd = openSync(real, "r");
    const info = fstatSync(fd);
    if (!info.isFile()) {
      closeSync(fd);
      throw Object.assign(new Error("not a file"), { status: 404 });
    }
    entry = { fd, size: info.size };
  }
  open.set(path, entry);
  while (open.size > MAX_OPEN) {
    const [oldest, value] = open.entries().next().value;
    open.delete(oldest);
    setTimeout(() => closeSync(value.fd), 5000);
  }
  return entry;
}

const reads = [];
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Encoding",
  "Access-Control-Max-Age": "86400",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "Timing-Allow-Origin": "*"
};

function handle(request, response) {
  const url = (request.url ?? "").split("?")[0];
  if (request.method === "OPTIONS") {
    response.writeHead(204, cors);
    response.end();
    return;
  }
  if (url === "/__dev-io-stats") {
    const body = JSON.stringify(reads);
    if ((request.url ?? "").includes("reset=1")) reads.length = 0;
    response.writeHead(200, { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(body);
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, cors);
    response.end();
    return;
  }
  let path = files.get(url);
  let entry;
  try {
    if (path) {
      const size = statSync(path).size;
      entry = { size, whole: true };
    } else {
      const route = [...roots.keys()].find((prefix) => url.startsWith(prefix));
      const suffix = route ? decodeURIComponent(url.slice(route.length)) : "";
      if (
        !route ||
        !suffix ||
        /[\\:]/u.test(suffix) ||
        suffix.split("/").some((part) => part === "" || part.startsWith("."))
      )
        throw Object.assign(new Error("invalid path"), { status: 403 });
      path = resolve(roots.get(route), suffix);
      entry = descriptor(path);
    }
  } catch (error) {
    response.writeHead(error.status ?? (error.code === "ENOENT" ? 404 : 500), cors);
    response.end();
    return;
  }
  const match = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? "");
  const start = match ? Number(match[1]) : 0;
  const end = match?.[2] ? Number(match[2]) : entry.size - 1;
  if ((request.headers.range && !match) || start > end || end >= entry.size) {
    response.writeHead(416, { ...cors, "Content-Range": `bytes */${entry.size}` });
    response.end();
    return;
  }
  const length = end - start + 1;
  const headers = {
    ...cors,
    "Accept-Ranges": "bytes",
    "Content-Length": String(length),
    "Content-Type": path.endsWith(".json") ? "application/json" : "application/octet-stream",
    "Cache-Control": "no-store",
    ...(match ? { "Content-Range": `bytes ${start}-${end}/${entry.size}` } : {})
  };
  if (request.method === "HEAD") {
    response.writeHead(match ? 206 : 200, headers);
    response.end();
    return;
  }
  if (entry.whole) {
    const bytes = readFileSync(path).subarray(start, end + 1);
    response.writeHead(match ? 206 : 200, headers);
    response.end(bytes);
    return;
  }
  const buffer = Buffer.allocUnsafe(length);
  const started = performance.now();
  const fill = (offset) => {
    readFd(entry.fd, buffer, offset, length - offset, start + offset, (error, bytesRead) => {
      if (error || bytesRead === 0) {
        if (!response.headersSent) response.writeHead(500, cors);
        response.end();
        return;
      }
      if (offset + bytesRead < length) {
        fill(offset + bytesRead);
        return;
      }
      if (reads.length >= 32768) reads.shift();
      reads.push([Math.round(started), Number((performance.now() - started).toFixed(2)), length]);
      response.writeHead(match ? 206 : 200, headers);
      response.end(buffer);
    });
  };
  fill(0);
}

const server = h2
  ? (() => {
      process.env.EENGINE_DEV_HTTPS = "1";
      // Dozens of concurrent ~1MiB range responses exceed Node's 10MB default
      // session memory, which resets the session (Chrome: ERR_HTTP2_PROTOCOL_ERROR).
      const secure = createSecureServer(
        {
          ...devHttps(repo),
          allowHTTP1: true,
          maxSessionMemory: 1024,
          settings: { initialWindowSize: 16 * 1024 ** 2, maxConcurrentStreams: 1000 }
        },
        handle
      );
      secure.on("session", (session) => {
        session.on("error", (error) => console.error("h2 session error:", error.code ?? error.message));
        session.on("goaway", (code) => code && console.error("h2 goaway:", code));
      });
      return secure;
    })()
  : createServer({ keepAliveTimeout: 60000 }, handle);
server.listen(port, "127.0.0.1", () => {
  console.log(
    `fast asset server ${h2 ? "https/h2" : "http/1.1"} on ${h2 ? "https" : "http"}://127.0.0.1:${port} -> ${release}`
  );
});
