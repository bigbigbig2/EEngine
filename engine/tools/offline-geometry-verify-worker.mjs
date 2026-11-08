import { parentPort } from 'node:worker_threads';
import { createReleaseReader } from './offline-release-reader.mjs';
import { verifyGeometryProduct, installGeometryVerifierFetch } from './offline-geometry-verifier.mjs';
import { inspectGeometryProduct } from './offline-geometry-inspector.mjs';
installGeometryVerifierFetch();
let busy = false, closing = false;
parentPort.on('message', async job => {
  if (job.type === 'close') {
    closing = true;
    if (!busy) parentPort.close();
    return;
  }
  if (busy || closing) throw new Error('Geometry verification worker has no task credit');
  busy = true;
  try {
    const read = createReleaseReader(job.directory, job.records);
    const result = job.mode === 'verify'
      ? await verifyGeometryProduct(job.product, read, progress => parentPort.postMessage({ type: 'progress', progress }))
      : job.mode === 'inspect' ? await inspectGeometryProduct(job.product, read)
        : (() => { throw new Error('Invalid geometry worker operation'); })();
    parentPort.postMessage({ type: 'result', result });
  } catch (error) { parentPort.postMessage({ type: 'failure', message: error.message, stack: error.stack }); }
  finally { busy = false; if (closing) parentPort.close(); }
});
