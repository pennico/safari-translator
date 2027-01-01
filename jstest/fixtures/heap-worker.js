/* Test only (served as /ext/engine/test-heap-worker.js, so worker.js's relative imports resolve): the engine worker
 * plus a "heap" method that reports the WASM heap (HEAP8.buffer.byteLength) and the models loaded in the current
 * instance. The extension itself never loads this file. */
"use strict";
importScripts("worker.js");
const handle = self.onmessage;
self.onmessage = (ev) => {
  const { id, method } = ev.data || {};
  if (method !== "heap") return handle(ev);
  const B = engine.bergamot;
  postMessage({ id, result: { bytes: B ? B.HEAP8.buffer.byteLength : 0, models: engine.models.size, instances: engine.instances } });
};
