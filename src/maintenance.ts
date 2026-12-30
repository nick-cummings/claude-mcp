import type { Pool } from 'pg';
import { connectionLifecycle, sweepLifecycle, touchConnection } from './lifecycle.js';
import type { Jobs } from './jobs/runner.js';

// One operator-only aggregate report. Never keep a list of candidate IDs.
export const MAINTENANCE_SQL = `
CREATE TABLE IF NOT EXISTS relay_maintenance (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  completed_at TIMESTAMPTZ NOT NULL,
  report JSONB NOT NULL
);
`;

export type Policy = { mode: 'report' | 'delete'; days: number };
export function maintenancePolicy(env: NodeJS.ProcessEnv): Policy {
  const mode = env.RELAY_CLEANUP_MODE ?? 'report';
  const configured = env.RELAY_INACTIVITY_DAYS;
  if ((mode !== 'report' && mode !== 'delete') || (mode === 'delete' && !configured)) {
    throw new Error('Cleanup deletion requires an explicit mode and inactivity interval.');
  }
  const days = Number(configured ?? '30');
  if (!/^[1-9][0-9]*$/.test(configured ?? '30') || !Number.isSafeInteger(days) || days > 90_000_000) {
    throw new Error('Inactivity must be a positive whole number of days within the timestamp range.');
  }
  return { mode, days };
}

export class Maintenance {
  constructor(private readonly db: Pool, readonly policy: Policy, private readonly jobs: Jobs) {}

  forOwner(owner: string) {
    return {
      touch: () => touchConnection(this.db, owner),
      status: async () => {
        const activity = await connectionLifecycle(this.db, owner, this.policy.days);
        const { rows } = await this.db.query<{ completed_at: Date }>('SELECT completed_at FROM relay_maintenance');
        return { ...activity, mode: this.policy.mode, last_sweep_at: rows[0]?.completed_at.toISOString() ?? null };
      },
    };
  }

  async run() {
    const started = performance.now();
    const { mode, days } = this.policy;
    const counts = await sweepLifecycle(this.db, days, mode);
    const expired_jobs = await this.jobs.store.sweep();
    const pending = await this.jobs.store.runnable();
    if (pending.length) this.jobs.recover(pending, started);
    const report = { mode, days, counts, expired_jobs, recovery_candidates: pending.length };
    await this.db.query(`INSERT INTO relay_maintenance(completed_at,report) VALUES (clock_timestamp(),$1)
      ON CONFLICT(singleton) DO UPDATE SET completed_at=excluded.completed_at,report=excluded.report`, [report]);
    return report;
  }
}
