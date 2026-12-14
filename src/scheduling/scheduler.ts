import type { ScheduledActionsAdapter, ScheduledAction } from '../memory/types.ts';
import type { GoalRunner } from './goalRunner.ts';
import { nextFireAt as computeNextFireAt } from './cron.ts';
import { createLogger } from '../utils/logger.ts';
import { assertError } from '../utils/assertError.ts';
import { raceWithTimeout } from '../utils/withTimeout.ts';

const log = createLogger('scheduler');

const DEFAULT_FIRE_TIMEOUT_MS = 180_000;

export interface SchedulerOptions {
  scheduledActions: ScheduledActionsAdapter;
  goalRunner: GoalRunner;
  /** Tick interval in ms. Default 15000. */
  tickMs?: number;
  /** Per-goal fire budget in ms. Default 180000 (3 min). A fire that exceeds
   *  it stops blocking the tick (the other due rows proceed) but keeps running
   *  — its own markError handling still applies if it eventually fails. */
  fireTimeoutMs?: number;
  /** Override Date.now (for tests). */
  now?: () => number;
}

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private ticking = false;
  private readonly scheduledActions: ScheduledActionsAdapter;
  private readonly goalRunner: GoalRunner;
  private readonly tickMs: number;
  private readonly fireTimeoutMs: number;
  private readonly now: () => number;

  constructor(opts: SchedulerOptions) {
    this.scheduledActions = opts.scheduledActions;
    this.goalRunner = opts.goalRunner;
    this.tickMs = opts.tickMs ?? 15_000;
    this.fireTimeoutMs = opts.fireTimeoutMs ?? DEFAULT_FIRE_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (!this.running || this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      await this.runTick();
    } finally {
      this.ticking = false;
    }
  }

  private async runTick(): Promise<void> {
    const now = this.now();
    let due: ScheduledAction[];
    try {
      due = this.scheduledActions.listDue(now);
    } catch (err) {
      assertError(err);
      log.error({ err }, `listDue failed: ${err.message}`);
      return;
    }

    if (due.length > 0) {
      log.info({ dueCount: due.length, now }, `tick: ${due.length} due action(s)`);
    } else {
      log.debug({ now }, 'tick: no due actions');
    }

    for (const row of due) {
      // Advance the schedule BEFORE firing so a crash mid-fire (process kill,
      // uncaught throw, infinite loop) doesn't tight-loop on the same goal.
      // Trade-off: a once-row may show as "done" before the goal actually finished;
      // if the goal then throws we override to "error". Acceptable.
      let advanced = false;
      try {
        if (row.schedule.kind === 'once') {
          this.scheduledActions.markFired(row.id, now, null);
        } else {
          const next = computeNextFireAt(row.schedule, now);
          this.scheduledActions.markFired(row.id, now, next);
        }
        advanced = true;
        log.info(
          {
            actionId: row.id,
            scheduleKind: row.schedule.kind,
            scheduledFor: row.nextFireAt,
            lateBy: now - row.nextFireAt,
            kind: row.kind,
            goal: row.goal,
          },
          `firing action ${row.id} (${row.kind}, ${row.schedule.kind})`,
        );
      } catch (err) {
        assertError(err);
        // Defense in depth: validateSchedule (Task 3) should have caught any
        // bad cron expression before storage, but if computeNextFireAt throws
        // here we can't safely re-fire the row — terminate it.
        log.error({ actionId: row.id, err }, `action ${row.id} advance failed: ${err.message}`);
        try {
          this.scheduledActions.markError(row.id);
        } catch (markErr) {
          assertError(markErr);
          log.error(
            { actionId: row.id, err: markErr },
            `action ${row.id} markError failed: ${markErr.message}`,
          );
        }
      }

      if (!advanced) {
        continue;
      }

      // The fire's success/failure handling lives INSIDE this closure so it
      // still runs even when the race below gives up waiting — a timed-out
      // fire that eventually fails is still marked `error`, exactly as if it
      // had failed within the budget.
      const fireSettled = (async (): Promise<void> => {
        try {
          await (row.kind === 'remind'
            ? this.goalRunner.remind(row.goal, row.ownerUserId)
            : this.goalRunner.fire(row.goal, row.ownerUserId));
        } catch (err) {
          assertError(err);
          log.error({ actionId: row.id, err }, `action ${row.id} fire failed: ${err.message}`);
          if (row.schedule.kind === 'once') {
            // Override the `done` we set in step 1: the action visibly failed.
            try {
              this.scheduledActions.markError(row.id);
            } catch (markErr) {
              assertError(markErr);
              log.error(
                { actionId: row.id, err: markErr },
                `action ${row.id} markError failed: ${markErr.message}`,
              );
            }
          }
          // For cron: status stays `active`, nextFireAt already advanced — retry next firing.
        }
      })();

      // Bound how long ONE goal can block the tick: a wedged fire must not
      // delay every other due action. The abandoned promise keeps running in
      // the background (there's no cancellation for an in-flight agent turn).
      const outcome = await raceWithTimeout(fireSettled, this.fireTimeoutMs);
      if (outcome === 'timeout') {
        log.warn(
          { actionId: row.id, timeoutMs: this.fireTimeoutMs, goal: row.goal },
          `action ${row.id} fire timed out after ${this.fireTimeoutMs}ms — continuing with the next due action`,
        );
      }
    }
  }
}
