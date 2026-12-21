import "dotenv/config";

import { closeDatabase } from "./db/client.js";
import { registerAllJobs, startJobWorker } from "./lib/jobs/index.js";
import { logger } from "./lib/logger.js";
import { parseMetricsPort, startMetricsServer } from "./metrics-server.js";

/**
 * Stand-alone worker entry (`node dist/worker.js`) for deployments that run the API with `WORKER_ENABLED=false`.
 * Same queue, same handlers; several processes are safe (FOR UPDATE SKIP LOCKED + dedupe keys).
 */
const metricsPort = parseMetricsPort(); // fail fast before the worker starts polling
registerAllJobs();
const worker = startJobWorker();
// Opt-in Prometheus listener for this process (own METRICS_PORT; job run metrics live here when the API runs WORKER_ENABLED=false).
const metricsServer = startMetricsServer((p) => logger.info(`Metrics listener on 0.0.0.0:${p}`), metricsPort);

async function shutdown(signal: string) {
  logger.info(`[shutdown] received ${signal}, stopping worker`);
  metricsServer?.close();
  await worker.stop();
  await closeDatabase();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
