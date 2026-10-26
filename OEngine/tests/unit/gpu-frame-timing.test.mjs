import assert from "node:assert/strict";
import test from "node:test";
import { GPUFrameTimingRing } from "../../.test-dist/framegraph/GPUFrameTiming.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
globalThis.GPUBufferUsage = { QUERY_RESOLVE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8 };
globalThis.GPUMapMode = { READ: 1 };
function fixture() {
  let tick = 100n,
    creates = 0;
  const pending = [];
  const device = {
    features: new Set(["timestamp-query"]),
    createQuerySet: (d) => ({ ...d, values: new BigUint64Array(d.count), destroy() {} }),
    createBuffer(d) {
      creates++;
      const bytes = new ArrayBuffer(d.size);
      return {
        ...d,
        bytes,
        destroy() {},
        mapAsync() {
          return new Promise((resolve) => pending.push(resolve));
        },
        getMappedRange(o, s) {
          return bytes.slice(o, o + s);
        },
        unmap() {}
      };
    }
  };
  const encoder = {
    beginComputePass({ timestampWrites: w }) {
      if (w) w.querySet.values[w.beginningOfPassWriteIndex] = tick++;
      return { end() {} };
    },
    resolveQuerySet(q, start, n, b) {
      for(let i=start;i<start+n;i++){if(q.values[i]===0n){q.values[i]=tick++;}}
      new BigUint64Array(b.bytes).set(q.values.subarray(start, start + n));
    },
    copyBufferToBuffer(a, ao, b, bo, n) {
      new Uint8Array(b.bytes, bo, n).set(new Uint8Array(a.bytes, ao, n));
    }
  };
  return {
    device,
    encoder,
    pending,
    get creates() {
      return creates;
    }
  };
}
test("pending mapping cannot reuse a ring slot; abort and out-of-order completion preserve labels", async () => {
  const f = fixture(),
    ledger = new ResourceAccounting(),
    ring = new GPUFrameTimingRing(f.device, 2, 8, ledger);
  ring.prepare();
  const first = ring.acquire("native"),
    second = ring.acquire("native");
  first.writes("first", "compute");
  first.resolve(f.encoder);
  first.markIssued(0,1);
  const a = first.download();
  second.writes("second", "compute");
  second.resolve(f.encoder);
  second.markIssued(0,2);
  const b = second.download();
  assert.equal(ring.acquire("native"), null);
  assert.equal(ring.evidence().dropped, 1);
  f.pending[1]();
  assert.equal((await b)[0].label, "second");
  const replacement = ring.acquire("native");
  replacement.abort();
  f.pending[0]();
  assert.equal((await a)[0].start, 100n);
  assert.equal(f.creates, 4, "two slots reuse their two buffers");
  ring.destroy();
  assert.equal(ledger.snapshot().totalBytes, 0);
});
test("released timing sessions cannot write into a reused physical slot", () => {
  const f = fixture();
  const ring = new GPUFrameTimingRing(f.device, 1, 4);
  ring.prepare();
  const old = ring.acquire("native");
  old.writes("old", "compute");
  old.abort();
  const next = ring.acquire("native");
  assert.equal(old.writes("stale", "compute"), undefined);
  assert.throws(() => old.resolve(f.encoder), /resolved/);
  assert.throws(() => old.bindSourceReceipt({}), /closed/);
  assert.equal(next.writes("next", "compute").intervalIndex, 0);
  next.writes("next-2", "compute");
  assert.equal(old.evidence().readbackBytes, 16);
  assert.equal(next.evidence().readbackBytes, 32);
  next.abort();
  ring.destroy();
});
test("destroy while mapping defers physical destruction and resolves one sample", async () => {
  const f = fixture(),
    ledger = new ResourceAccounting(),
    ring = new GPUFrameTimingRing(f.device, 1, 4, ledger);
  ring.prepare();
  const s = ring.acquire("native");
  s.writes("kernel","compute");
  s.resolve(f.encoder);
  s.markIssued(0,1);
  const p = s.download();
  ring.destroy();
  assert.ok(ledger.snapshot().totalBytes > 0);
  f.pending[0]();
  await p;
  assert.equal(ledger.snapshot().totalBytes, 0);
});
test("physical ledger deduplicates imports and reports retired peaks independently", () => {
  const ledger = new ResourceAccounting(),
    physical = {},
    input = { kind: "buffer", owner: "scratch", bytes: 128 };
  const handle = ledger.created(input, physical);
  assert.equal(ledger.created(input, physical), handle);
  assert.equal(ledger.snapshot().totalBytes, 128);
  ledger.setRetired(handle, true);
  assert.equal(ledger.snapshot().retiredBytes, 128);
  assert.equal(ledger.snapshot().liveBytes, 0);
  ledger.destroyed(handle);
  assert.equal(ledger.snapshot().totalBytes, 0);
  assert.equal(ledger.snapshot().retiredPeakBytes, 128);
});
test("a failed query page waits for every other pending mapping before releasing its slot", async () => {
  const f = fixture();
  let readbacks = 0,
    settleOther;
  const create = f.device.createBuffer;
  f.device.createBuffer = (d) => {
    const buffer = create(d);
    if (d.usage & GPUBufferUsage.MAP_READ) {
      const index = readbacks++;
      buffer.mapAsync = () =>
        index === 0
          ? Promise.reject(new Error("first page failed"))
          : new Promise((resolve) => (settleOther = resolve));
    }
    return buffer;
  };
  const ring = new GPUFrameTimingRing(f.device, 1, 2048);
  ring.prepare();
  const s = ring.acquire("native");

  for (let i = 0; i < 1025; i++) s.writes("pass" + i, "compute");
  s.resolve(f.encoder);
  s.markIssued(0,1);
  const result = s.download().then(
    () => null,
    (error) => error
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(ring.evidence().pending, 1);
  assert.equal(ring.acquire("native"), null);
  settleOther();
  assert.match((await result).message, /first page failed/);
  assert.equal(ring.evidence().pending, 0);
  ring.destroy();
});
