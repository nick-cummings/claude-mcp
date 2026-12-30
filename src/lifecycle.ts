import type { Pool } from 'pg';
import { CredentialError } from './credentials/errors.js';

// On the first upgrade PostgreSQL assigns the current time to existing
// connections. Repeated builds must never move that grace period forward.
export const LIFECYCLE_SQL = `
ALTER TABLE relay_connections ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS relay_connections_activity_idx ON relay_connections(last_activity_at);
`;

type Database = Pick<Pool, 'query'>;
const activity = 'GREATEST(c.last_activity_at, k.validated_at, k.last_used_at)';

function checkDays(days: number | null) {
  if (days !== null && (!Number.isSafeInteger(days) || days <= 0)) throw new Error('Expected a positive whole number of inactivity days.');
}

// Record authenticated tool use before starting work, even without a
// provider request. OAuth refresh and passive status reads do not call this.
export async function touchConnection(db: Database, owner: string): Promise<void> {
  const touched = await db.query(`UPDATE relay_connections
    SET last_activity_at=GREATEST(last_activity_at, clock_timestamp())
    WHERE id=$1 AND revoked_at IS NULL`, [owner]);
  if (!touched.rowCount) throw new CredentialError('CLAUDE_KEY_REQUIRED');
}

export async function connectionLifecycle(db: Database, owner: string, days: number | null) {
  checkDays(days);
  const { rows: [row] } = await db.query<{ active: Date; eligible: Date | null }>(`
    SELECT ${activity} AS active, ${activity} + $2 * interval '24 hours' AS eligible
    FROM relay_connections c LEFT JOIN relay_credentials k ON k.owner_id=c.id
    WHERE c.id=$1 AND c.revoked_at IS NULL`, [owner, days]);
  if (!row) throw new CredentialError('CLAUDE_KEY_REQUIRED');
  return { last_activity_at: row.active.toISOString(), eligible_at: row.eligible?.toISOString() ?? null, inactivity_days: days };
}

type SweepCounts = { connections: number; enrollments: number; codes: number; sessions: number; access_tokens: number };
// Calculate the same deadline as connectionLifecycle. Subtracting the largest
// allowed interval from now() would predate PostgreSQL's earliest timestamp.
const dormant = `
  SELECT c.id FROM relay_connections c LEFT JOIN relay_credentials k ON k.owner_id=c.id
  WHERE ${activity} + $1 * interval '24 hours' <= now()`;

// Keep consumed refresh hashes for replay detection until their connection
// is removed. The counts below exclude children removed by a parent cascade.
export async function sweepLifecycle(db: Pool, days: number | null, mode: 'report' | 'delete' = 'report'): Promise<SweepCounts> {
  checkDays(days);
  if (mode === 'report') {
    // One snapshot, no writes or row locks. Never select keys or return IDs.
    const { rows } = await db.query<SweepCounts>(`
      WITH dormant AS (${dormant})
      SELECT
        (SELECT count(*)::int FROM dormant) AS connections,
        (SELECT count(*)::int FROM relay_oauth_pending WHERE expires_at<=now()) AS enrollments,
        (SELECT count(*)::int FROM relay_oauth_codes WHERE expires_at<=now()
          AND connection_id NOT IN (SELECT id FROM dormant)) AS codes,
        (SELECT count(*)::int FROM relay_management_sessions WHERE expires_at<=now()
          AND connection_id NOT IN (SELECT id FROM dormant)) AS sessions,
        (SELECT count(*)::int FROM relay_oauth_tokens t JOIN relay_oauth_grants g ON t.grant_id=g.id
          WHERE t.kind='access' AND t.expires_at<=now() AND g.connection_id NOT IN (SELECT id FROM dormant)) AS access_tokens`,
    [days]);
    return rows[0]!;
  }
  if (mode !== 'delete' || days === null) throw new Error('Cleanup requires explicit deletion and a positive inactivity period.');
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    // Serialize concurrent sweeps, including cascades and protocol pruning.
    await tx.query('SELECT pg_advisory_xact_lock(728109265)');
    let connections = 0;
    // Match the parent-first locking order of enrollment, rotation and
    // key replacement. Skip busy connections until the next sweep.
    const candidates = await tx.query<{ id: string }>(`${dormant} FOR UPDATE OF c SKIP LOCKED`, [days]);
    if (candidates.rowCount) {
      const ids = candidates.rows.map(row => row.id);
      // A provider may have just finished and updated only the key row.
      // Lock it too, then check the latest committed activity before delete.
      await tx.query('SELECT 1 FROM relay_credentials WHERE owner_id=ANY($1::text[]) FOR UPDATE', [ids]);
      const deleted = await tx.query(`
        DELETE FROM relay_connections WHERE id=ANY($2::text[]) AND id IN (${dormant})`, [days, ids]);
      connections = deleted.rowCount ?? 0;
    }
    const enrollments = await tx.query('DELETE FROM relay_oauth_pending WHERE expires_at <= now()');
    const codes = await tx.query('DELETE FROM relay_oauth_codes WHERE expires_at <= now()');
    const sessions = await tx.query('DELETE FROM relay_management_sessions WHERE expires_at <= now()');
    const tokens = await tx.query("DELETE FROM relay_oauth_tokens WHERE kind='access' AND expires_at <= now()");
    await tx.query('COMMIT');
    return { connections, enrollments: enrollments.rowCount ?? 0, codes: codes.rowCount ?? 0,
      sessions: sessions.rowCount ?? 0, access_tokens: tokens.rowCount ?? 0 };
  } catch (error) {
    await tx.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { tx.release(); }
}
