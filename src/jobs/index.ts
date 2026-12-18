import type { Logger } from "pino";
import type { Db } from "../lib/db.js";
import { saveYesterday } from "../modules/attendance/index.js";
import { pruneNotifications } from "../modules/notifications/index.js";
import { remindDueTasks } from "../modules/tasks/index.js";
import { startJobs } from "./runner.js";

const HOUR = 3_600_000;

/** The scheduled jobs of the app. Add a job here; the runner takes care of locking. */
export function startScheduledJobs(db: Db, logger: Logger) {
  return startJobs(db, logger, [
    { name: "task-reminders", lockId: 7001, everyMs: 6 * HOUR, run: () => remindDueTasks(db) },
    { name: "attendance-days", lockId: 7003, everyMs: 6 * HOUR, run: () => saveYesterday(db) },
    {
      name: "prune-notifications",
      lockId: 7002,
      everyMs: 24 * HOUR,
      run: () => pruneNotifications(db),
    },
  ]);
}
