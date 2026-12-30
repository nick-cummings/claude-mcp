import { randomUUID } from 'node:crypto';
import type { Pool, QueryResultRow } from 'pg';

export type JobRef = { owner: string; grant: string; id: string };
export type Job = {
  tool: string;
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  inference: 'not_sent' | 'outcome_unknown' | 'response_received';
  created_at: string;
  expires_at: string;
  output?: string;
};
export type Claim = JobRef & {
  lease: string;
  tool: string;
  input: string;
  checkpoint?: string;
  credentialVersion: string;
};
export class JobError extends Error {
  constructor(readonly code: 'JOB_CONFLICT' | 'JOB_NOT_FOUND') {
    super(code === 'JOB_CONFLICT' ? 'This job ID already belongs to a different request.' :
      'The job is unavailable, expired or no longer active.');
  }
}

// The id ledger outlives the payload. A late duplicate or an old request
// after key rotation cannot silently become a second billable submission.
export const JOBS_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS relay_grant_owner_idx ON relay_oauth_grants(connection_id,id);
CREATE TABLE IF NOT EXISTS relay_job_ids (
  owner_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  job_id UUID NOT NULL,
  PRIMARY KEY (owner_id, job_id),
  FOREIGN KEY (owner_id, grant_id) REFERENCES relay_oauth_grants(connection_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS relay_jobs (
  owner_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  job_id UUID NOT NULL,
  credential_version UUID NOT NULL,
  tool TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','completed','failed','cancelled','unknown')),
  inference TEXT NOT NULL DEFAULT 'not_sent'
    CHECK (inference IN ('not_sent','outcome_unknown','response_received')),
  lease UUID,
  lease_until TIMESTAMPTZ,
  input TEXT,
  checkpoint TEXT,
  output TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (owner_id,job_id),
  FOREIGN KEY (owner_id,job_id) REFERENCES relay_job_ids(owner_id,job_id) ON DELETE CASCADE,
  CHECK ((state = 'running') = (lease IS NOT NULL) AND (state = 'running') = (lease_until IS NOT NULL)),
  CHECK ((state IN ('queued','running')) = (input IS NOT NULL)),
  CHECK ((state = 'running' AND inference = 'response_received') = (checkpoint IS NOT NULL)),
  CHECK ((state IN ('completed','failed')) = (output IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS relay_jobs_expiry_idx ON relay_jobs(expires_at);
CREATE INDEX IF NOT EXISTS relay_jobs_resume_idx ON relay_jobs(created_at)
  WHERE state IN ('queued','running');

-- Apply to old writers too, including OAuth refresh-token replay revocation.
CREATE OR REPLACE FUNCTION relay_drop_credential_jobs() RETURNS trigger LANGUAGE plpgsql AS $job$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.status = 'missing' OR NEW.credential_version IS DISTINCT FROM OLD.credential_version THEN
    DELETE FROM relay_jobs WHERE owner_id=OLD.owner_id;
  END IF;
  RETURN NULL;
END;
$job$;
CREATE OR REPLACE TRIGGER relay_on_job_key_change
AFTER DELETE OR UPDATE OF credential_version,status ON relay_credentials
FOR EACH ROW EXECUTE FUNCTION relay_drop_credential_jobs();

CREATE OR REPLACE FUNCTION relay_drop_revoked_jobs() RETURNS trigger LANGUAGE plpgsql AS $job$
BEGIN
  IF TG_TABLE_NAME = 'relay_connections' THEN
    DELETE FROM relay_job_ids WHERE owner_id=OLD.id;
  ELSE
    DELETE FROM relay_job_ids WHERE owner_id=OLD.connection_id AND grant_id=OLD.id;
  END IF;
  RETURN NULL;
END;
$job$;
CREATE OR REPLACE TRIGGER relay_on_connection_revoke AFTER UPDATE OF revoked_at ON relay_connections
FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION relay_drop_revoked_jobs();
CREATE OR REPLACE TRIGGER relay_on_grant_revoke AFTER UPDATE OF revoked_at ON relay_oauth_grants
FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION relay_drop_revoked_jobs();
`;

const identity = (ref: JobRef) => [ref.owner, ref.grant, ref.id];
const scoped = 'j.owner_id=$1 AND j.grant_id=$2 AND j.job_id=$3';
const usable = `j.expires_at > clock_timestamp() AND EXISTS (
  SELECT 1 FROM relay_connections c
  JOIN relay_oauth_grants g ON g.connection_id=c.id
  JOIN relay_credentials k ON k.owner_id=c.id
  WHERE c.id=j.owner_id AND g.id=j.grant_id AND c.revoked_at IS NULL AND g.revoked_at IS NULL
    AND k.credential_version=j.credential_version
)`;
const leased = `${scoped} AND ${usable} AND j.state='running' AND j.lease=$4 AND j.lease_until>clock_timestamp()`;
const eligible = `(j.state='queued' OR (j.state='running' AND j.lease_until<=clock_timestamp()
  AND j.inference IN ('not_sent','response_received')))`;
const abandoned = `j.state='running' AND j.lease_until<=clock_timestamp() AND j.inference='outcome_unknown'`;
const retired = 'input=NULL, checkpoint=NULL, lease=NULL, lease_until=NULL';
const fields = 'j.tool,j.state,j.inference,j.created_at,j.expires_at,j.output';

type Row = QueryResultRow & Pick<Job, 'state' | 'inference' | 'tool'> & {
  created_at: Date; expires_at: Date; output: string | null;
};
function visible(row?: Row): Job {
  if (!row) throw new JobError('JOB_NOT_FOUND');
  return {
    tool: row.tool, state: row.state, inference: row.inference,
    created_at: row.created_at.toISOString(), expires_at: row.expires_at.toISOString(),
    ...(row.output === null ? {} : { output: row.output }),
  };
}

export class JobStore {
  constructor(private readonly db: Pool, readonly retentionHours: number) {
    if (!Number.isFinite(retentionHours) || retentionHours <= 0) throw new Error('Invalid job retention.');
  }

  async submit(ref: JobRef, tool: string, fingerprint: string, input: string): Promise<Job> {
    const tx = await this.db.connect();
    try {
      await tx.query('BEGIN');
      // Follow the same lock order as credential mutation and revocation.
      const parent = await tx.query('SELECT 1 FROM relay_connections WHERE id=$1 AND revoked_at IS NULL FOR UPDATE', [ref.owner]);
      if (!parent.rowCount) throw new JobError('JOB_NOT_FOUND');
      const grant = await tx.query(`SELECT 1 FROM relay_oauth_grants
        WHERE connection_id=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE`, [ref.owner, ref.grant]);
      if (!grant.rowCount) throw new JobError('JOB_NOT_FOUND');
      const key = await tx.query<{ credential_version: string; status: string }>(`SELECT credential_version,status
        FROM relay_credentials WHERE owner_id=$1 AND status<>'missing' FOR SHARE`, [ref.owner]);
      if (!key.rows[0]) throw new JobError('JOB_NOT_FOUND');
      const inserted = await tx.query(`INSERT INTO relay_job_ids (owner_id,grant_id,job_id)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, identity(ref));
      let job: Job;
      if (inserted.rowCount) {
        if (key.rows[0].status !== 'ready') throw new JobError('JOB_NOT_FOUND');
        const saved = await tx.query<Row>(`INSERT INTO relay_jobs AS j
          (owner_id,grant_id,job_id,credential_version,tool,fingerprint,input,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,statement_timestamp()+$8*interval '1 hour') RETURNING ${fields}`,
        [...identity(ref), key.rows[0].credential_version, tool, fingerprint, input, this.retentionHours]);
        job = visible(saved.rows[0]);
      } else {
        // A provider rejection may mark the key as needing attention.
        // Its existing receipt must remain available on safe replay.
        await this.resolveUnknown(ref, tx);
        const old = await tx.query<Row & { fingerprint: string }>(`SELECT ${fields},j.fingerprint
          FROM relay_jobs j WHERE ${scoped} AND ${usable}`, identity(ref));
        job = visible(old.rows[0]);
        if (old.rows[0]!.fingerprint !== fingerprint || job.tool !== tool) throw new JobError('JOB_CONFLICT');
      }
      await tx.query('COMMIT');
      return job;
    } catch (error) {
      await tx.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { tx.release(); }
  }

  // A lost worker after dispatch cannot tell whether the provider received
  // the request. This is terminal unless its response was already persisted.
  private async resolveUnknown(ref?: JobRef, db: Pick<Pool, 'query'> = this.db) {
    await db.query(`UPDATE relay_jobs j SET state='unknown',${retired},
      expires_at=statement_timestamp()+$1*interval '1 hour'
      WHERE ${abandoned} AND j.expires_at>clock_timestamp()
      ${ref ? 'AND j.owner_id=$2 AND j.grant_id=$3 AND j.job_id=$4' : ''}`,
    [this.retentionHours, ...(ref ? identity(ref) : [])]);
  }

  async read(ref: JobRef): Promise<Job> {
    await this.resolveUnknown(ref);
    const read = await this.db.query<Row>(`SELECT ${fields} FROM relay_jobs j WHERE ${scoped} AND ${usable}`, identity(ref));
    return visible(read.rows[0]);
  }

  async cancel(ref: JobRef): Promise<Job> {
    const cancelled = await this.db.query<Row>(`UPDATE relay_jobs j
      SET state=CASE WHEN ${abandoned} THEN 'unknown' ELSE 'cancelled' END,${retired},
        expires_at=statement_timestamp()+$4*interval '1 hour'
      WHERE ${scoped} AND ${usable} AND j.state IN ('queued','running') RETURNING ${fields}`,
    [...identity(ref), this.retentionHours]);
    return cancelled.rows[0] ? visible(cancelled.rows[0]) : this.read(ref);
  }

  async claim(ref: JobRef): Promise<Claim | null> {
    const lease = randomUUID();
    const { rows: [row] } = await this.db.query<{
      tool: string; input: string; checkpoint: string | null; credential_version: string;
    }>(`UPDATE relay_jobs j SET state='running',lease=$4,lease_until=clock_timestamp()+interval '5 minutes'
      WHERE ${scoped} AND ${usable} AND ${eligible}
      RETURNING j.tool,j.input,j.checkpoint,j.credential_version`, [...identity(ref), lease]);
    return row ? { ...ref, lease, tool: row.tool, input: row.input, credentialVersion: row.credential_version,
      ...(row.checkpoint === null ? {} : { checkpoint: row.checkpoint }) } : null;
  }

  async active(claim: Claim): Promise<boolean> {
    const result = await this.db.query(`SELECT 1 FROM relay_jobs j WHERE ${leased}`, [...identity(claim), claim.lease]);
    return Boolean(result.rowCount);
  }

  // Yield local work to a later invocation. Never relinquish a dispatch
  // while it is uncertain whether the provider received it.
  async release(claim: Claim, checkpointOnly = false): Promise<boolean> {
    const result = await this.db.query(`UPDATE relay_jobs j SET lease_until=clock_timestamp()
      WHERE ${leased} AND (j.inference='response_received' OR (j.inference='not_sent' AND NOT $5::boolean))`,
    [...identity(claim), claim.lease, checkpointOnly]);
    return Boolean(result.rowCount);
  }

  async dispatch(claim: Claim, credentialVersion: string): Promise<void> {
    const result = await this.db.query(`UPDATE relay_jobs j SET inference='outcome_unknown'
      WHERE ${leased} AND j.inference='not_sent' AND j.credential_version=$5
      AND EXISTS (SELECT 1 FROM relay_credentials WHERE owner_id=j.owner_id AND status='ready')`,
    [...identity(claim), claim.lease, credentialVersion]);
    if (!result.rowCount) throw new JobError('JOB_NOT_FOUND');
  }

  async checkpoint(claim: Claim, value: string): Promise<void> {
    const result = await this.db.query(`UPDATE relay_jobs j SET inference='response_received',checkpoint=$5
      WHERE ${leased} AND j.inference='outcome_unknown'`, [...identity(claim), claim.lease, value]);
    if (!result.rowCount) throw new JobError('JOB_NOT_FOUND');
  }

  async finish(claim: Claim, output: string, failed: boolean): Promise<void> {
    const result = await this.db.query(`UPDATE relay_jobs j SET state=$5,output=$6,${retired},
      expires_at=statement_timestamp()+$7*interval '1 hour'
      WHERE ${leased} AND (j.inference<>'outcome_unknown' OR $5='failed')`,
    [...identity(claim), claim.lease, failed ? 'failed' : 'completed', output, this.retentionHours]);
    if (!result.rowCount) throw new JobError('JOB_NOT_FOUND');
  }

  async sweep(): Promise<number> {
    const removed = await this.db.query('DELETE FROM relay_jobs WHERE expires_at<=clock_timestamp()');
    await this.resolveUnknown();
    return removed.rowCount ?? 0;
  }

  async runnable(): Promise<JobRef[]> {
    // One recovery invocation only needs a page of identifiers. A direct
    // claim via a poll remains available regardless of the queue position.
    const jobs = await this.db.query<JobRef>(`SELECT j.owner_id AS owner,j.grant_id AS grant,j.job_id AS id
      FROM relay_jobs j WHERE ${eligible} AND ${usable} ORDER BY j.created_at LIMIT 32`);
    return jobs.rows;
  }
}
