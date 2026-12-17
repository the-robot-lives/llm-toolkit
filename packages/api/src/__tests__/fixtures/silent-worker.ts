// 〚📁:parse-worker-fixtures〛 Worker fixtures for ParsePool tests :: intentionally broken/
// silent worker entries used to prove fallback and timeout paths. Loaded via workerUrl.
import { parentPort } from "node:worker_threads";

parentPort?.on("message", () => {
  // Simulate a hung worker: accept the job, never reply (exercises the timeout path).
});
