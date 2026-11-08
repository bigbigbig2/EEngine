import { closeSync, mkdirSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { logPath, snapshotPath } = workerData;
mkdirSync(dirname(logPath), { recursive: true });
if (snapshotPath) mkdirSync(dirname(snapshotPath), { recursive: true });
// Never append a new measurement to a previous run's identity.
const log = openSync(logPath, "ax");
parentPort.on("message", (message) => {
  if (message.type === "close") {
    closeSync(log);
    parentPort.postMessage({ type: "closed" });
    parentPort.close();
    return;
  }
  const bytes = Buffer.from(message.events.join(""));
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(log, bytes, offset, bytes.length - offset);
    if (!written) throw new Error("Short diagnostic write");
    offset += written;
  }
  if (message.snapshot !== undefined) {
    const pending = snapshotPath + ".partial";
    writeFileSync(pending, message.snapshot);
    renameSync(pending, snapshotPath);
  }
  parentPort.postMessage({ type: "written", events: message.events.length });
});
parentPort.postMessage({ type: "ready" });
