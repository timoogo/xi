import { once } from "node:events";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const require = createRequire(import.meta.url);

/**
 * Another connection, on another thread (as the Next.js server and the watch worker are other
 * processes), takes the database write lock and keeps it for `holdMs` before committing.
 * Resolves once the lock is held; `released` resolves after its commit.
 */
export async function holdWriteLock(path: string, holdMs: number) {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const Database = require(workerData.module);
    const db = new Database(workerData.path);
    db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS lock_holder (at INTEGER); INSERT INTO lock_holder VALUES (1);");
    parentPort.postMessage("locked");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
    db.exec("COMMIT");
    db.close();
    parentPort.postMessage("released");
  `, { eval: true, workerData: { module: require.resolve("better-sqlite3"), path, holdMs } });
  const released = new Promise<void>((resolve, reject) => {
    worker.on("message", message => { if (message === "released") resolve(); });
    worker.on("error", reject);
  });
  const [first] = await once(worker, "message") as [string];
  if (first !== "locked") throw new Error(`unexpected lock holder message: ${first}`);
  return { released: released.then(() => worker.terminate()).then(() => undefined) };
}
