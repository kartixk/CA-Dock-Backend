import type { Logger } from "pino";
import type { Db } from "../lib/db.js";

export type Job = {
  name: string;
  /** Stable number for the database lock; two jobs must not share one. */
  lockId: number;
  everyMs: number;
  run: () => Promise<void>;
};

/**
 * Runs each job on its schedule. A transaction-level advisory lock means that when several
 * copies of the backend run, only one of them does the work for a given tick.
 */
export function startJobs(db: Db, logger: Logger, jobs: Job[]) {
  const timers = jobs.map((job) => {
    const tick = async () => {
      try {
        await db.withAdvisoryLock(job.lockId, job.run);
      } catch (err) {
        logger.error({ err, job: job.name }, "scheduled job failed");
      }
    };
    // First run shortly after start, so a restart does not skip a day.
    setTimeout(() => void tick(), 30_000).unref();
    const timer = setInterval(() => void tick(), job.everyMs);
    timer.unref();
    return timer;
  });
  return () => timers.forEach(clearInterval);
}
