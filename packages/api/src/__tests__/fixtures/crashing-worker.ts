// 〚📁:parse-worker-fixtures〛 Worker fixtures for ParsePool tests :: intentionally broken/
// silent worker entries used to prove fallback and timeout paths. Loaded via workerUrl.
import { parentPort } from "node:worker_threads";

parentPort?.on("message", () => {
  // Simulate an instantaneous worker crash while a job is in flight.
  process.exit(1);
});
