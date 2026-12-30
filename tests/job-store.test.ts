import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RELAY_AUTH_SCHEMA_SQL } from '../src/auth/store.js';
import { CREDENTIALS_SCHEMA_SQL } from '../src/credentials/repository.js';
import { JOBS_SQL, JobStore, type JobRef } from '../src/jobs/store.js';
import { LIFECYCLE_SQL, sweepLifecycle } from '../src/lifecycle.js';

const connectionString = process.env.TEST_DATABASE_URL;

// Isolate each run from the full relay suite. No provider or real key here.
describe.skipIf(!connectionString)('durable, connection-scoped job storage', { timeout: 30_000 }, () => {
  const schema = 'jobs_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString });
  const db = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const store = new JobStore(db, 24);
  const peer = new JobStore(db, 24);
  const key = randomUUID();
  const a = { owner: 'a', grant: 'one', id: randomUUID() };
  const b = { owner: 'b', grant: 'two', id: a.id };
  const notFound = { code: 'JOB_NOT_FOUND' };
  const submit = (ref = a) => store.submit(ref, 'ask_claude', 'digest', 'encrypted-input');
  const loseWorker = async (ref = a) => {
    await db.query("UPDATE relay_jobs SET lease_until=now()-interval '1 second' WHERE owner_id=$1 AND job_id=$2", [ref.owner, ref.id]);
  };
  const row = async (ref: JobRef) => (await db.query('SELECT * FROM relay_jobs WHERE owner_id=$1 AND job_id=$2', [ref.owner, ref.id])).rows[0];

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    for (const migration of [RELAY_AUTH_SCHEMA_SQL, CREDENTIALS_SCHEMA_SQL, LIFECYCLE_SQL, JOBS_SQL]) await db.query(migration);
  });
  beforeEach(async () => {
    await db.query(`TRUNCATE relay_oauth_clients CASCADE;
      INSERT INTO relay_oauth_clients (client_id,metadata) VALUES ('client','{}');
      INSERT INTO relay_connections (id,client_id) VALUES ('a','client'),('b','client');
      INSERT INTO relay_oauth_grants (id,connection_id,client_id,resource,scopes)
        VALUES ('one','a','client','test','{claude:interact}'),('two','b','client','test','{claude:interact}'),
          ('other','a','client','test','{claude:interact}');`);
    await db.query(`INSERT INTO relay_credentials
      (owner_id,credential_version,status,encryption_key_id,ciphertext,iv,auth_tag,display_suffix,validated_at)
      SELECT id,$1,'ready','test','synthetic','iv','tag','TEST',now() FROM relay_connections`, [key]);
  });
  afterAll(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it('yields local work and checkpoints without releasing ambiguous dispatches or accepting late writes', async () => {
    await submit();
    const first = (await store.claim(a))!;
    expect(await store.release(first, true)).toBe(false);
    expect(await store.release(first)).toBe(true);
    const next = (await peer.claim(a))!;
    await expect(store.dispatch(first, key)).rejects.toMatchObject(notFound);
    await peer.dispatch(next, key);
    expect(await peer.release(next)).toBe(false);
    expect(await store.claim(a)).toBeNull();
    await peer.checkpoint(next, 'saved');
    expect(await peer.release(next, true)).toBe(true);
    const resumed = (await store.claim(a))!;
    expect(resumed.checkpoint).toBe('saved');
    await expect(peer.finish(next, 'late', false)).rejects.toMatchObject(notFound);
    await expect(store.dispatch(resumed, key)).rejects.toMatchObject(notFound);
    await store.finish(resumed, 'success', false);
    expect(await store.read(a)).toMatchObject({ state: 'completed', output: 'success', inference: 'response_received' });
  });

  it('deduplicates concurrent submissions by request fingerprint, without exposing internal fields', async () => {
    const [job, duplicate] = await Promise.all([submit(), peer.submit(a, 'ask_claude', 'digest', 'different-nonce')]);
    expect(duplicate).toEqual(job);
    expect(job).toEqual({ tool: 'ask_claude', state: 'queued', inference: 'not_sent',
      created_at: expect.any(String), expires_at: expect.any(String) });
    expect(Date.parse(job.expires_at) - Date.parse(job.created_at)).toBe(86_400_000);
    expect(await store.runnable()).toEqual([a]);
    await expect(store.submit(a, 'ask_claude', 'changed', 'other')).rejects.toMatchObject({ code: 'JOB_CONFLICT' });
    await expect(store.submit(a, 'inspect_cad', 'digest', 'other')).rejects.toMatchObject({ code: 'JOB_CONFLICT' });
    const before = await row(a);
    await db.query(JOBS_SQL);
    expect(await row(a)).toEqual(before);
  });

  it('isolates grants, including different grants for the same owner, and allows independent UUIDs per owner', async () => {
    await submit();
    for (const ref of [{ ...a, grant: 'other' }, { ...a, grant: 'two' }, { ...b, grant: 'one' }]) {
      await expect(store.read(ref)).rejects.toMatchObject(notFound);
      await expect(store.cancel(ref)).rejects.toMatchObject(notFound);
      await expect(submit(ref)).rejects.toMatchObject(notFound);
      expect(await store.claim(ref)).toBeNull();
    }
    await submit(b);
    expect(await store.cancel(b)).toMatchObject({ state: 'cancelled', inference: 'not_sent' });
    expect(await row(b)).toMatchObject({ input: null, output: null, checkpoint: null });
    expect(await store.read(a)).toMatchObject({ state: 'queued' });
  });

  it('allows only one worker, one billed dispatch and one provider checkpoint across separate clients', async () => {
    await submit();
    const claims = (await Promise.all([store.claim(a), peer.claim(a)])).filter(c => c !== null);
    expect(claims).toHaveLength(1);
    const claim = claims[0]!;
    expect(claim).toMatchObject({ input: 'encrypted-input', credentialVersion: key });
    expect(await peer.active(claim)).toBe(true);
    await expect(store.checkpoint(claim, 'premature')).rejects.toMatchObject(notFound);
    await expect(store.dispatch(claim, randomUUID())).rejects.toMatchObject(notFound);
    const dispatches = await Promise.allSettled([store.dispatch(claim, key), peer.dispatch(claim, key)]);
    expect(dispatches.map(d => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(peer.finish(claim, 'premature', false)).rejects.toMatchObject(notFound);
    await store.checkpoint(claim, 'encrypted-response');
    await expect(peer.checkpoint(claim, 'second')).rejects.toMatchObject(notFound);
    expect(await store.read(a)).toMatchObject({ state: 'running', inference: 'response_received' });
    await store.finish(claim, 'encrypted-output', false);
    expect(await row(a)).toMatchObject({ input: null, checkpoint: null, lease: null, lease_until: null });
    const complete = await peer.read(a);
    expect(complete).toMatchObject({ state: 'completed', inference: 'response_received', output: 'encrypted-output' });
    expect(await peer.read(a)).toEqual(complete);
    expect(await submit()).toEqual(complete);
    expect(await store.cancel(a)).toEqual(complete);
    expect(await store.claim(a)).toBeNull();
    expect(await store.active(claim)).toBe(false);
    await expect(peer.finish(claim, 'overwrite', false)).rejects.toMatchObject(notFound);
  });

  it('reclaims before dispatch or after checkpoint while fencing the abandoned worker at every transition', async () => {
    await submit();
    const first = (await store.claim(a))!;
    expect(await peer.runnable()).toEqual([]);
    await loseWorker();
    expect(await peer.runnable()).toEqual([a]);
    await expect(store.dispatch(first, key)).rejects.toMatchObject(notFound);
    const second = (await peer.claim(a))!;
    expect(second.lease).not.toBe(first.lease);
    expect(await store.active(first)).toBe(false);
    await expect(store.dispatch(first, key)).rejects.toMatchObject(notFound);
    await peer.dispatch(second, key);
    await peer.checkpoint(second, 'encrypted-completion');
    await loseWorker();
    expect(await store.sweep()).toBe(0);
    expect(await store.runnable()).toEqual([a]);
    const third = (await store.claim(a))!;
    expect(third).toMatchObject({ input: first.input, checkpoint: 'encrypted-completion' });
    await expect(peer.finish(second, 'stale', false)).rejects.toMatchObject(notFound);
    await expect(store.dispatch(third, key)).rejects.toMatchObject(notFound);
    await store.finish(third, 'done', false);
    expect(await store.read(a)).toMatchObject({ state: 'completed', inference: 'response_received' });
  });

  it.each(['poll', 'sweep', 'resubmit'])('never replays a lost provider call, including on %s', async path => {
    await submit();
    const claim = (await store.claim(a))!;
    await store.dispatch(claim, key);
    await loseWorker();
    expect(await peer.claim(a)).toBeNull();
    expect(await peer.runnable()).toEqual([]);
    if (path === 'sweep') await peer.sweep();
    if (path === 'resubmit') expect(await submit()).toMatchObject({ state: 'unknown' });
    expect(await peer.read(a)).toMatchObject({ state: 'unknown', inference: 'outcome_unknown' });
    expect(await submit()).toMatchObject({ state: 'unknown' });
    expect(await row(a)).toMatchObject({ input: null, checkpoint: null, output: null });
    await expect(store.checkpoint(claim, 'late')).rejects.toMatchObject(notFound);
  });

  it.each(['not_sent', 'outcome_unknown', 'response_received'])('makes cancellation terminal at %s', async inference => {
    await submit();
    const claim = (await store.claim(a))!;
    if (inference !== 'not_sent') await store.dispatch(claim, key);
    if (inference === 'response_received') await store.checkpoint(claim, 'response');
    const cancelled = await peer.cancel(a);
    expect(cancelled).toMatchObject({ state: 'cancelled', inference });
    expect(await store.active(claim)).toBe(false);
    expect(await store.cancel(a)).toEqual(cancelled);
    expect(await store.claim(a)).toBeNull();
    await expect(store.finish(claim, 'late', true)).rejects.toMatchObject(notFound);
    await expect(store.checkpoint(claim, 'late')).rejects.toMatchObject(notFound);
    expect(await row(a)).toMatchObject({ input: null, checkpoint: null, output: null });
  });

  it('renews retention on completion, denies expired data before the sweep, and remembers spent IDs after it', async () => {
    await submit();
    const claim = (await store.claim(a))!;
    await db.query("UPDATE relay_jobs SET expires_at=now()+interval '1 minute'");
    await store.finish(claim, 'encrypted-error', true);
    expect(await store.read(a)).toMatchObject({ state: 'failed', output: 'encrypted-error', inference: 'not_sent' });
    expect((await row(a)).expires_at.getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
    await db.query("UPDATE relay_jobs SET expires_at=now()-interval '1 minute'");
    await expect(peer.read(a)).rejects.toMatchObject(notFound);
    await expect(submit()).rejects.toMatchObject(notFound);
    expect((await Promise.all([store.sweep(), peer.sweep()])).sort()).toEqual([0,1]);
    expect(await row(a)).toBeUndefined();
    await expect(submit()).rejects.toMatchObject(notFound);
  });

  it('returns an existing rejection after key failure but rolls back new jobs and spent IDs', async () => {
    await submit();
    const claim = (await store.claim(a))!;
    await store.dispatch(claim, key);
    await db.query("UPDATE relay_credentials SET status='needs_attention' WHERE owner_id='a'");
    await store.finish(claim, 'encrypted-provider-error', true);
    expect(await submit()).toMatchObject({ state: 'failed', output: 'encrypted-provider-error', inference: 'outcome_unknown' });
    await expect(submit({ ...a, id: randomUUID() })).rejects.toMatchObject(notFound);
    expect((await db.query('SELECT 1 FROM relay_job_ids')).rowCount).toBe(1);
  });

  it('blocks all access to an expired running job even before physical cleanup', async () => {
    await submit();
    const claim = (await store.claim(a))!;
    await db.query("UPDATE relay_jobs SET expires_at=now()-interval '1 minute', lease_until=now()-interval '1 second'");
    expect(await peer.runnable()).toEqual([]);
    expect(await peer.active(claim)).toBe(false);
    expect(await peer.claim(a)).toBeNull();
    await expect(peer.cancel(a)).rejects.toMatchObject(notFound);
    await expect(store.dispatch(claim, key)).rejects.toMatchObject(notFound);
    await expect(store.finish(claim, 'expired', false)).rejects.toMatchObject(notFound);
  });

  it.each([
    ['replacement', "UPDATE relay_credentials SET credential_version=gen_random_uuid() WHERE owner_id='a'"],
    ['removal', "DELETE FROM relay_credentials WHERE owner_id='a'"],
    ['rollback removal', "UPDATE relay_credentials SET status='missing',ciphertext=NULL,iv=NULL,auth_tag=NULL,encryption_key_id=NULL,display_suffix=NULL,validated_at=NULL WHERE owner_id='a'"],
    ['replay revocation', "UPDATE relay_oauth_grants SET revoked_at=now() WHERE id='one'"],
    ['connection revocation', "UPDATE relay_connections SET revoked_at=now() WHERE id='a'"],
    ['connection deletion', "DELETE FROM relay_connections WHERE id='a'"],
  ])('invalidates pending and completed jobs on credential or authorization change via %s', async (_, statement) => {
    const finished = { ...a, id: randomUUID() };
    await submit(); await submit(finished); await submit(b);
    await store.finish((await store.claim(finished))!, 'encrypted-output', false);
    const claim = (await store.claim(a))!;
    await db.query(statement);
    expect(await store.active(claim)).toBe(false);
    await expect(store.dispatch(claim, key)).rejects.toMatchObject(notFound);
    await expect(store.read(finished)).rejects.toMatchObject(notFound);
    await expect(submit()).rejects.toMatchObject(notFound);
    expect(await row(a)).toBeUndefined();
    expect(await row(finished)).toBeUndefined();
    expect(await peer.read(b)).toMatchObject({ state: 'queued' });
  });

  it('removes payloads and replay identifiers with a dormant owner while retaining active peers', async () => {
    await submit(); await submit(b);
    await db.query("UPDATE relay_connections SET last_activity_at=now()-interval '100 days' WHERE id='a'");
    await db.query("UPDATE relay_credentials SET validated_at=now()-interval '100 days' WHERE owner_id='a'");
    expect(await sweepLifecycle(db, 30, 'delete')).toMatchObject({ connections: 1 });
    expect(await row(a)).toBeUndefined();
    expect((await db.query('SELECT owner_id FROM relay_job_ids')).rows).toEqual([{ owner_id: 'b' }]);
    expect(await peer.read(b)).toMatchObject({ state: 'queued' });
  });
});
