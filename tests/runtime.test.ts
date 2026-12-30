import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { createDatabase, runtimeFromEnvironment } from '../src/runtime.js';

describe('deployment configuration boundaries', () => {
  it.each(['ssl=false', 'sslmode=disable', 'sslmode=no-verify', 'sslmode=require&uselibpqcompat=true'])('retains certificate verification with remote URL flags: %s', async flags => {
    const database = createDatabase(`postgresql://test-user:test-password@db.example.test/test?${flags}`);
    // Inspect the real driver's parsed connection configuration, not only the
    // application Pool options, since URL flags can override the latter.
    const client = new Client(database.options);
    expect(client.ssl).toEqual({ rejectUnauthorized: true });
    await database.end();
  });
  it('permits a non-TLS loopback database for local development', async () => {
    const database = createDatabase('postgresql://test-user:test-password@127.0.0.1/test');
    expect(new Client(database.options).ssl).toBe(false);
    await database.end();
  });
  it('does not infer per-user setup from a shared Anthropic environment key', () => {
    expect(runtimeFromEnvironment({ ANTHROPIC_API_KEY: 'synthetic-legacy-key' })).toBeUndefined();
  });
  it.each(['CLAUDE_PUBLIC_ORIGIN', 'BETTER_AUTH_URL'])('accepts %s without a password-auth secret', async originName => {
    const configured = runtimeFromEnvironment({
      DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1/test',
      [originName]: 'http://127.0.0.1:3000',
      CREDENTIAL_ENCRYPTION_KEY_ID: 'test',
      CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ test: Buffer.alloc(32, 9).toString('base64') }),
    });
    expect(configured?.runtime.origin).toBe('http://127.0.0.1:3000');
    await configured?.database.end();
  });
  it.each([undefined, 'too-short', 'a'.repeat(24)])('gates production submissions on maintenance configuration (%#)', async secret => {
    const configured = runtimeFromEnvironment({
      VERCEL_ENV: 'production', ...(secret ? { CRON_SECRET: secret } : {}),
      DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1/test',
      CLAUDE_PUBLIC_ORIGIN: 'https://relay.example.test',
      CREDENTIAL_ENCRYPTION_KEY_ID: 'test',
      CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ test: Buffer.alloc(32, 9).toString('base64') }),
    })!;
    try {
      expect(configured.runtime.jobs.accepting).toBe(secret?.length === 24);
      if (!configured.runtime.jobs.accepting) {
        const id = crypto.randomUUID();
        const response = await configured.runtime.jobs.start({ owner: 'test', grant: 'test', id },
          { job_id: id, tool: 'ask_claude', arguments_json: '{}' }, {}, performance.now());
        expect(response.structuredContent).toMatchObject({ error: 'JOB_MAINTENANCE_UNAVAILABLE' });
      }
    } finally { await configured.database.end(); }
  });
  it('prefers the explicit relay origin and accepts zero for validation on every use', async () => {
    const configured = runtimeFromEnvironment({
      DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1/test',
      CLAUDE_PUBLIC_ORIGIN: 'https://relay.example.test',
      BETTER_AUTH_URL: 'https://old.example.test',
      BETTER_AUTH_SECRET: 'unused-not-a-password',
      CREDENTIAL_ENCRYPTION_KEY_ID: 'test',
      CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ test: Buffer.alloc(32, 9).toString('base64') }),
      CLAUDE_KEY_REVALIDATION_HOURS: '0',
    });
    expect(configured?.runtime.auth.urls.issuer).toBe('https://relay.example.test/api/auth');
    await configured?.database.end();
  });
  it.each(['-1', 'NaN', 'Infinity', ''])('rejects an invalid revalidation interval without exposing configuration: %s', interval => {
    expect(() => runtimeFromEnvironment({
      DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1/test',
      CLAUDE_PUBLIC_ORIGIN: 'http://127.0.0.1:3000',
      CREDENTIAL_ENCRYPTION_KEY_ID: 'test',
      CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ test: Buffer.alloc(32, 9).toString('base64') }),
      CLAUDE_KEY_REVALIDATION_HOURS: interval,
    })).toThrow('CLAUDE_KEY_REVALIDATION_HOURS must be a nonnegative number.');
  });
  it('does not activate relay setup from a leftover Better Auth signing secret', () => {
    expect(runtimeFromEnvironment({ BETTER_AUTH_SECRET: 'unused-legacy-secret' })).toBeUndefined();
  });
  it('does not include malformed database configuration in thrown errors', () => {
    const secret = 'synthetic-private-invalid-connection-string';
    let error: unknown;
    try { createDatabase(secret); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(`${JSON.stringify(error)} ${String(error)}`).not.toContain(secret);
  });
});
