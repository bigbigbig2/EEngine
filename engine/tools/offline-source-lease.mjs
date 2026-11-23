import { spawn } from "node:child_process";

/** Task-owned Windows read handles deny writes, rename and deletion until EOF.
 * Hashing under this lease authenticates one immutable build session. A new
 * recovery/verification invocation must acquire and hash its own session. */
export async function acquireOfflineSourceLease(executable, paths, signal) {
  signal?.throwIfAborted();
  const child = spawn(executable, ["source-session"], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
  let failure,
    closed = false,
    closing = false,
    stderr = "",
    stdout = "";
  let accept, reject;
  const ready = new Promise((yes, no) => {
    accept = yes;
    reject = no;
  });
  const fail = (error) => {
    failure ??= error;
    reject(error);
  };
  const exited = new Promise((resolve) =>
    child.once("close", (code) => {
      closed = true;
      if (!closing || code !== 0) {
        // Windows ERROR_ACCESS_DENIED from a read-only open: the repository folder may
        // carry a sandbox ACL that denies executables started inside it (see
        // native-tool-paths.mjs).
        const hint = /lease: 5\b/.test(stderr)
          ? " (access denied: run the native tools from outside the repository: node engine/tools/stage-native-tools.mjs, then set EENGINE_NATIVE_TOOL_DIR)"
          : "";
        fail(new Error(`Immutable source lease exited ${code}: ${stderr.trim()}${hint}`));
      }
      resolve();
    })
  );
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  child.stderr.on("data", (bytes) => {
    stderr = (stderr + bytes).slice(-4096);
  });
  child.stdout.on("data", (bytes) => {
    stdout += bytes;
    if (stdout.length > 128) {
      fail(new Error("Invalid immutable source lease receipt"));
      child.kill();
    } else if (stdout.includes("\n")) {
      if (stdout.trim() !== '{"sourceLease":1}')
        fail(new Error("Unsupported immutable source lease receipt"));
      else accept();
    }
  });
  const abort = () => {
    fail(signal.reason);
    child.kill();
  };
  signal?.addEventListener("abort", abort, { once: true });
  const close = async () => {
    child.ref();
    signal?.removeEventListener("abort", abort);
    closing = true;
    child.stdin.end();
    await exited;
  };
  try {
    const buffers = [Buffer.alloc(4)];
    buffers[0].writeUInt32LE(paths.length);
    for (const path of paths) {
      const bytes = Buffer.from(path, "utf8"),
        header = Buffer.alloc(4);
      header.writeUInt32LE(bytes.length);
      buffers.push(header, bytes);
    }
    child.stdin.write(Buffer.concat(buffers));
    await ready;
    signal?.throwIfAborted();
    // The lease is subordinate to its pipe-owning task. A caller that exits
    // without finally cannot leave an orphan service keeping Node alive.
    child.unref();
    child.stdin.unref();
    child.stdout.unref();
    child.stderr.unref();
    return {
      assert() {
        signal?.throwIfAborted();
        if (failure || closed || closing) throw failure ?? new Error("Immutable source session is closed");
      },
      close
    };
  } catch (error) {
    child.kill();
    await close();
    throw error;
  }
}
