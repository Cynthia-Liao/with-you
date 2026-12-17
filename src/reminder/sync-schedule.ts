import { CalendarError } from "../calendar/errors";
import type { TimeRange } from "../calendar/types";
import type { Scheduler } from "./scheduler";
import { nextDailySync, syncRangeAt, syncRetryDelayMs, type readReminderSyncPolicy } from "./sync-policy";

const dailyKey = "reminder-sync:daily";
const retryKey = "reminder-sync:startup-retry";

export function startReminderSynchronization(
  scheduler: Pick<Scheduler, "schedule" | "cancel">,
  policy: ReturnType<typeof readReminderSyncPolicy>,
  sync: (range: TimeRange, startup: boolean) => Promise<{ complete: boolean; retryable: boolean }>,
  clock = Date.now,
): { ready: Promise<void>; stop: () => void } {
  let stopped = false;
  let running: { startup: boolean; work: Promise<boolean> } | undefined;

  function run(startup: boolean): Promise<boolean> {
    if (running) {
      if (!startup || running.startup) return running.work;
      return running.work.then(() => stopped ? false : run(true));
    }
    const work = (async () => {
      try {
        const result = await sync(syncRangeAt(clock(), policy), startup);
        if (!result.complete) console.error("Reminder synchronization was incomplete.");
        return result.retryable;
      } catch (error) {
        console.error("Reminder synchronization failed.");
        return error instanceof CalendarError && error.retryable;
      }
    })().finally(() => { running = undefined; });
    running = { startup, work };
    return work;
  }

  function scheduleDaily(): void {
    if (stopped) return;
    scheduler.schedule(dailyKey, nextDailySync(clock(), policy), async () => {
      try {
        await run(false);
      } finally {
        scheduleDaily();
      }
    });
  }

  scheduleDaily();
  const ready = (async () => {
    if (await run(true) && !stopped) {
      scheduler.schedule(retryKey, clock() + syncRetryDelayMs, async () => { await run(true); });
    }
  })();

  return {
    ready,
    stop() {
      stopped = true;
      scheduler.cancel(retryKey);
      scheduler.cancel(dailyKey);
    },
  };
}
