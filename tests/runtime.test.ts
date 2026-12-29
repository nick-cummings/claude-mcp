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
  it('does not include malformed database configuration in thrown errors', () => {
    const secret = 'synthetic-private-invalid-connection-string';
    let error: unknown;
    try { createDatabase(secret); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(`${JSON.stringify(error)} ${String(error)}`).not.toContain(secret);
  });
});
