import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Scheduler } from '../../src/scheduling/scheduler.ts';
import type { ScheduledAction, ScheduledActionsAdapter } from '../../src/memory/types.ts';
import type { GoalRunner } from '../../src/scheduling/goalRunner.ts';
import * as cron from '../../src/scheduling/cron.ts';
import { nextFireAt as computeNextFireAt } from '../../src/scheduling/cron.ts';
import { captureLogs } from '../helpers/captureLogs.ts';

function makeAdapter(initial: ScheduledAction[]): ScheduledActionsAdapter & {
  rows: ScheduledAction[];
} {
  const rows = initial.map((r) => ({ ...r }));
  return {
    rows,
    add: (): ScheduledAction => {
      throw new Error('not used');
    },
    listActiveForOwner: (userId: number) =>
      rows.filter((r) => r.status === 'active' && r.ownerUserId === userId),
    listDue: (now: number) =>
      rows
        .filter((r) => r.status === 'active' && r.nextFireAt <= now)
        .sort((a, b) => a.nextFireAt - b.nextFireAt),
    markFired: (id: number, at: number, next: number | null) => {
      const r = rows.find((x) => x.id === id);
      if (!r || r.status !== 'active') {
        return;
      }
      r.lastFiredAt = at;
      if (next === null) {
        r.status = 'done';
      } else {
        r.nextFireAt = next;
      }
    },
    markError: (id: number) => {
      const r = rows.find((x) => x.id === id);
      if (r && (r.status === 'active' || r.status === 'done')) {
        r.status = 'error';
      }
    },
    cancel: (id: number, userId: number) => {
      const r = rows.find((x) => x.id === id && x.ownerUserId === userId);
      if (!r) {
        return false;
      }
      r.status = 'cancelled';
      return true;
    },
    get: (id: number) => rows.find((x) => x.id === id) ?? null,
  };
}

function makeGoalRunner(impl?: (goal: string) => Promise<void>): GoalRunner & {
  calls: string[];
  reminders: string[];
} {
  const calls: string[] = [];
  const reminders: string[] = [];
  return {
    calls,
    reminders,
    fire: async (goal: string): Promise<void> => {
      calls.push(goal);
      if (impl) {
        await impl(goal);
      }
    },
    remind: async (text: string): Promise<void> => {
      reminders.push(text);
      if (impl) {
        await impl(text);
      }
    },
  };
}

function onceRow(over: Partial<ScheduledAction> = {}): ScheduledAction {
  return {
    id: 1,
    goal: 'remind me water plants',
    schedule: { kind: 'once', at: 1000 },
    status: 'active',
    nextFireAt: 1000,
    lastFiredAt: null,
    createdAt: 0,
    ownerUserId: 1,
    kind: 'act',
    ...over,
  };
}

function cronRow(over: Partial<ScheduledAction> = {}): ScheduledAction {
  return {
    id: 2,
    goal: 'morning briefing',
    schedule: { kind: 'cron', expr: '0 8 * * *' },
    status: 'active',
    nextFireAt: 1000,
    lastFiredAt: null,
    createdAt: 0,
    ownerUserId: 1,
    kind: 'act',
    ...over,
  };
}

describe('Scheduler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('fires a due once-row and marks it done', async () => {
    const adapter = makeAdapter([onceRow({ nextFireAt: 500 })]);
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 2000,
    });
    s.start();
    await s.tick();
    s.stop();
    expect(goalRunner.calls).toEqual(['remind me water plants']);
    expect(adapter.rows[0].status).toBe('done');
    expect(adapter.rows[0].lastFiredAt).toBe(2000);
  });

  it('delivers a remind row verbatim, without running the goal agent', async () => {
    const adapter = makeAdapter([
      onceRow({ nextFireAt: 500, kind: 'remind', goal: 'add the rule' }),
    ]);
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 2000,
    });
    s.start();
    await s.tick();
    s.stop();
    expect(goalRunner.reminders).toEqual(['add the rule']);
    expect(goalRunner.calls).toEqual([]);
    expect(adapter.rows[0].status).toBe('done');
  });

  it('a once remind that cannot be delivered flips to error', async () => {
    const logs = captureLogs();
    const adapter = makeAdapter([onceRow({ nextFireAt: 500, kind: 'remind' })]);
    const goalRunner = makeGoalRunner(async () => {
      throw new Error('no chat');
    });
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 2000,
    });
    s.start();
    await s.tick();
    s.stop();
    expect(adapter.rows[0].status).toBe('error');
    logs.restore();
  });

  it('fires a due cron-row and advances nextFireAt; status stays active', async () => {
    const now = Date.UTC(2026, 3, 26, 6, 0, 0); // some fixed UTC instant
    const cron = cronRow({ nextFireAt: now - 1000 });
    const adapter = makeAdapter([cron]);
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => now,
    });
    s.start();
    await s.tick();
    s.stop();
    expect(goalRunner.calls).toHaveLength(1);
    expect(adapter.rows[0].status).toBe('active');
    expect(adapter.rows[0].nextFireAt).toBeGreaterThan(now);
    // sanity: matches cron utility
    const expected = computeNextFireAt({ kind: 'cron', expr: '0 8 * * *' }, now);
    expect(adapter.rows[0].nextFireAt).toBe(expected);
  });

  it('cron throw leaves status active; nextFireAt advanced; logs to stderr', async () => {
    const logs = captureLogs();
    const now = Date.UTC(2026, 3, 26, 6, 0, 0);
    const adapter = makeAdapter([cronRow({ nextFireAt: now - 1000 })]);
    const goalRunner = makeGoalRunner(async () => {
      throw new Error('agent boom');
    });
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => now,
    });
    s.start();
    await s.tick();
    s.stop();
    expect(adapter.rows[0].status).toBe('active');
    expect(adapter.rows[0].nextFireAt).toBeGreaterThan(now);
    const calls = logs.text();
    expect(calls).toMatch(/action 2 fire failed: agent boom/);
    logs.restore();
  });

  it('once throw flips status to error', async () => {
    const logs = captureLogs();
    const adapter = makeAdapter([onceRow({ nextFireAt: 500 })]);
    const goalRunner = makeGoalRunner(async () => {
      throw new Error('nope');
    });
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    s.start();
    await s.tick();
    s.stop();
    expect(adapter.rows[0].status).toBe('error');
    logs.restore();
  });

  it('fires multiple due rows in listDue ascending order', async () => {
    const adapter = makeAdapter([
      onceRow({ id: 10, goal: 'second', nextFireAt: 900 }),
      onceRow({ id: 11, goal: 'first', nextFireAt: 500 }),
    ]);
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    s.start();
    await s.tick();
    s.stop();
    expect(goalRunner.calls).toEqual(['first', 'second']);
  });

  it('listDue throwing bails the tick; no fires; logs to stderr', async () => {
    const logs = captureLogs();
    const goalRunner = makeGoalRunner();
    const broken: ScheduledActionsAdapter = {
      add: () => {
        throw new Error('not used');
      },
      listActiveForOwner: () => [],
      listDue: () => {
        throw new Error('db gone');
      },
      markFired: () => {},
      markError: () => {},
      cancel: () => false,
      get: () => null,
    };
    const s = new Scheduler({
      scheduledActions: broken,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    s.start();
    await expect(s.tick()).resolves.toBeUndefined();
    s.stop();
    expect(goalRunner.calls).toEqual([]);
    const calls = logs.text();
    expect(calls).toMatch(/listDue failed: db gone/);
    logs.restore();
  });

  it('logs both advance and markError failures (double-error defensive path)', async () => {
    const logs = captureLogs();
    // Force computeNextFireAt to throw on a cron row to trigger the
    // "advance failed" branch in the scheduler.
    const cronSpy = vi.spyOn(cron, 'nextFireAt').mockImplementation(() => {
      throw new Error('cron broke');
    });
    const adapter = makeAdapter([cronRow({ nextFireAt: 500 })]);
    // Override markError to also throw, exercising the inner catch.
    adapter.markError = () => {
      throw new Error('db gone');
    };
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    s.start();
    await s.tick();
    s.stop();
    const calls = logs.text();
    expect(calls).toMatch(/advance failed: cron broke/);
    expect(calls).toMatch(/markError failed: db gone/);
    // No fire happened because advance failed.
    expect(goalRunner.calls).toEqual([]);
    cronSpy.mockRestore();
    logs.restore();
  });

  it('tick() is a no-op when the scheduler is not running', async () => {
    const adapter = makeAdapter([onceRow({ nextFireAt: 500 })]);
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    // Never started.
    await s.tick();
    expect(goalRunner.calls).toEqual([]);
    // Started then stopped.
    s.start();
    s.stop();
    await s.tick();
    expect(goalRunner.calls).toEqual([]);
  });

  it('start() is idempotent — no double interval', async () => {
    vi.setSystemTime(0);
    const adapter = makeAdapter([onceRow({ nextFireAt: 0 })]);
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    s.start();
    s.start();
    await vi.advanceTimersByTimeAsync(150);
    s.stop();
    // Only one interval scheduled, so only one tick fired the row before
    // it was marked done.
    expect(goalRunner.calls).toHaveLength(1);
  });

  it('tick is reentrancy-safe (overlapping ticks are no-ops)', async () => {
    const adapter = makeAdapter([
      onceRow({ id: 20, goal: 'a', nextFireAt: 100 }),
      onceRow({ id: 21, goal: 'b', nextFireAt: 200 }),
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const goalRunner = makeGoalRunner(async () => {
      await gate;
    });
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    s.start();
    // Fire two ticks in parallel: only the first should process due rows.
    // The second must be a no-op while the first is still mid-flight.
    const p1 = s.tick();
    const p2 = s.tick();
    // p2 resolves immediately as a no-op (does not await fire).
    await p2;
    expect(goalRunner.calls).toEqual(['a']);
    release();
    await p1;
    s.stop();
    // Both rows fired exactly once — not 2x rows from a re-entrant tick.
    expect(goalRunner.calls).toEqual(['a', 'b']);
  });

  it('a wedged goal times out (warning logged) and the next due row still fires', async () => {
    const logs = captureLogs();
    const adapter = makeAdapter([
      onceRow({ id: 1, goal: 'wedged', nextFireAt: 100 }),
      onceRow({ id: 2, goal: 'next', nextFireAt: 200 }),
    ]);
    const goalRunner = makeGoalRunner(async (goal) => {
      if (goal === 'wedged') {
        await new Promise<never>(() => {});
      }
    });
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
      fireTimeoutMs: 5_000,
    });
    s.start();
    const p = s.tick();
    await vi.advanceTimersByTimeAsync(5_000);
    await p;
    s.stop();
    expect(goalRunner.calls).toEqual(['wedged', 'next']);
    expect(logs.text()).toMatch(/action 1 fire timed out/);
    // Advanced before firing, and the fire never settled — stays done.
    expect(adapter.rows[0].status).toBe('done');
    expect(adapter.rows[1].status).toBe('done');
    logs.restore();
  });

  it('a timed-out once-fire that later fails is still marked error', async () => {
    const logs = captureLogs();
    let rejectFire!: (e: Error) => void;
    const adapter = makeAdapter([onceRow({ id: 1, nextFireAt: 100 })]);
    const goalRunner = makeGoalRunner(
      () =>
        new Promise<void>((_, reject) => {
          rejectFire = reject;
        }),
    );
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
      fireTimeoutMs: 1_000,
    });
    s.start();
    const p = s.tick();
    await vi.advanceTimersByTimeAsync(1_000);
    await p;
    s.stop();
    expect(adapter.rows[0].status).toBe('done');
    rejectFire(new Error('late boom'));
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.rows[0].status).toBe('error');
    expect(logs.text()).toMatch(/action 1 fire failed: late boom/);
    logs.restore();
  });

  it('stop() clears the interval cleanly — no further ticks fire', async () => {
    vi.setSystemTime(0);
    const adapter = makeAdapter([onceRow({ nextFireAt: 0 })]);
    const goalRunner = makeGoalRunner();
    const s = new Scheduler({
      scheduledActions: adapter,
      goalRunner,
      tickMs: 100,
      now: () => 1000,
    });
    s.start();
    s.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(goalRunner.calls).toEqual([]);
  });
});
