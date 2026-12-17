const maxTimerDelay = 2_147_483_647;

interface TimerDriver {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

interface ScheduledTask {
  at: number;
  run: () => Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

export class SchedulerStateError extends Error {}

export class Scheduler {
  private readonly jobs = new Map<string, ScheduledTask>();
  private readonly running = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly clock = Date.now, private readonly timers: TimerDriver = { setTimeout, clearTimeout }) {}

  schedule(key: string, at: number, run: () => Promise<void>): boolean {
    if (this.closed || !Number.isFinite(at)) throw new SchedulerStateError("Cannot schedule reminder.");
    if (this.jobs.has(key)) return false;
    const task = { at, run };
    this.jobs.set(key, task);
    try {
      this.arm(key, task);
    } catch (error) {
      this.cancel(key);
      throw error;
    }
    return true;
  }

  has(key: string): boolean {
    return this.jobs.has(key);
  }

  cancel(key: string): boolean {
    const task = this.jobs.get(key);
    if (!task) return false;
    this.jobs.delete(key);
    if (task.timer !== undefined) this.timers.clearTimeout(task.timer);
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const key of this.jobs.keys()) this.cancel(key);
    await Promise.allSettled(this.running);
  }

  private arm(key: string, task: ScheduledTask): void {
    const delay = Math.max(1, Math.min(maxTimerDelay, task.at - this.clock()));
    task.timer = this.timers.setTimeout(() => {
      if (this.jobs.get(key) !== task) return;
      if (this.clock() < task.at) {
        try {
          this.arm(key, task);
        } catch {
          this.cancel(key);
          console.error("Reminder timer could not be rearmed.");
        }
        return;
      }
      this.jobs.delete(key);
      const running = (async () => task.run())();
      this.running.add(running);
      void running.catch(() => console.error("Reminder job failed unexpectedly."))
        .finally(() => this.running.delete(running));
    }, delay);
    task.timer.unref?.();
  }
}
