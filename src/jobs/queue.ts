import type { Logger } from "pino";

type Task = () => Promise<void>;

/**
 * The one place heavy work (PDF batches, ZIPs, bulk email) is handed off. Today it runs in this
 * process, a few at a time. When load grows the same `enqueue` can be backed by BullMQ and Redis
 * with a separate worker, with no change to the callers (ARCH section 25).
 */
export function createQueue(logger: Logger, concurrency = 2) {
  const waiting: { name: string; run: Task }[] = [];
  let running = 0;

  function next() {
    while (running < concurrency && waiting.length) {
      const job = waiting.shift()!;
      running += 1;
      job
        .run()
        .catch((err: unknown) => logger.error({ err, job: job.name }, "job failed"))
        .finally(() => {
          running -= 1;
          next();
        });
    }
  }
  return {
    enqueue(name: string, run: Task) {
      waiting.push({ name, run });
      next();
    },
    get size() {
      return waiting.length + running;
    },
  };
}
export type Queue = ReturnType<typeof createQueue>;
