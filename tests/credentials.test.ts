import { describe, expect, it, vi, afterEach } from 'vitest';
import { CredentialCipher, CredentialVault, normalizeCredential, type CredentialCandidate } from '../src/credentials/index.js';
import { ProviderError } from '../src/claude/provider.js';
import { deferred, ENCRYPTION_KEY, KEY_A, KEY_B, vaultFixture } from './credentials-fixtures.js';

afterEach(() => vi.unstubAllEnvs());

describe('credential encryption', () => {
  it('uses distinct IVs, keeps plaintext out of storage, and survives a new cipher instance', () => {
    const cipher = new CredentialCipher({ activeKeyId: 'v1', keys: { v1: ENCRYPTION_KEY } });
    const first = cipher.seal('A', 'revision', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    const second = cipher.seal('A', 'revision', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(JSON.stringify(first)).not.toContain(KEY_A);
    expect(JSON.stringify(cipher)).not.toContain(ENCRYPTION_KEY);
    const restarted = new CredentialCipher({ activeKeyId: 'v1', keys: { v1: ENCRYPTION_KEY } });
    expect(restarted.open('A', 'revision', 'workspace-A', first)).toEqual({ apiKey: KEY_A, workspaceId: 'workspace-A' });
  });

  it.each([
    ['another owner', 'B', 'revision', 'workspace-A'],
    ['another revision', 'A', 'revision-2', 'workspace-A'],
    ['another workspace', 'A', 'revision', 'workspace-B'],
    ['removed workspace', 'A', 'revision', undefined],
  ])('rejects an otherwise valid record copied to %s', (_name, owner, revision, workspace) => {
    const { cipher } = vaultFixture();
    const encrypted = cipher.seal('A', 'revision', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    expect(() => cipher.open(owner!, revision!, workspace, encrypted)).toThrow('Saved credentials are temporarily unavailable');
  });

  it.each(['ciphertext', 'tag', 'iv'] as const)('rejects a modified %s without exposing the record', field => {
    const { cipher } = vaultFixture();
    const encrypted = cipher.seal('A', 'revision', { apiKey: KEY_A });
    const bytes = Buffer.from(encrypted[field], 'base64');
    bytes[0] = bytes[0]! ^ 1;
    encrypted[field] = bytes.toString('base64');
    try {
      cipher.open('A', 'revision', undefined, encrypted);
      throw new Error('Expected decryption to fail.');
    } catch (error) {
      expect(error).toMatchObject({ code: 'CREDENTIAL_STORAGE_UNAVAILABLE' });
      expect(JSON.stringify(error)).not.toContain(KEY_A);
      expect(error).not.toHaveProperty('cause');
    }
  });

  it('reads old encryption versions during rotation and uses the new active version for new writes', () => {
    const { cipher } = vaultFixture();
    const old = cipher.seal('A', 'revision', { apiKey: KEY_A });
    const rotated = new CredentialCipher({ activeKeyId: 'v2', keys: { v1: ENCRYPTION_KEY, v2: Buffer.alloc(32, 72).toString('base64') } });
    expect(rotated.open('A', 'revision', undefined, old).apiKey).toBe(KEY_A);
    expect(rotated.seal('A', 'revision-2', { apiKey: KEY_B }).keyId).toBe('v2');
    const missingOldKey = new CredentialCipher({ activeKeyId: 'v2', keys: { v2: Buffer.alloc(32, 72).toString('base64') } });
    expect(() => missingOldKey.open('A', 'revision', undefined, old)).toThrow('Saved credentials are temporarily unavailable');
  });

  it('rejects invalid key configuration without echoing secret values', () => {
    expect(() => new CredentialCipher({ activeKeyId: 'v1', keys: { v1: 'secret-value' } })).toThrow('32 random bytes');
    expect(() => new CredentialCipher({ activeKeyId: 'missing', keys: { v1: ENCRYPTION_KEY } })).toThrow('not configured');
  });
});

describe('credential lifecycle and isolation', () => {
  it('validates before persistence, returns masked status, and reloads from durable repository state', async () => {
    const validate = vi.fn(async (_candidate: CredentialCandidate) => {});
    const { vault, repository, cipher } = vaultFixture(validate);
    expect(await vault.hasUsableKey('A')).toBe(false);
    const result = await vault.save('A', { apiKey: `  ${KEY_A}\n`, workspaceId: 'workspace-A' });
    expect(validate).toHaveBeenCalledWith({ apiKey: KEY_A, workspaceId: 'workspace-A' });
    expect(result).toMatchObject({ configured: true, status: 'ready', displaySuffix: 'aaaa', workspaceId: 'workspace-A' });
    expect(JSON.stringify(result)).not.toContain(KEY_A);
    expect(JSON.stringify(repository.records.get('A'))).not.toContain(KEY_A);
    const restarted = new CredentialVault({ repository, cipher, validate });
    expect(await restarted.withCredential('A', async credential => credential.apiKey)).toBe(KEY_A);
  });

  it('accepts new provider key prefixes and rejects unsafe HTTP credential characters', () => {
    expect(normalizeCredential({ apiKey: 'future-key-format-x' })).toEqual({ apiKey: 'future-key-format-x' });
    for (const apiKey of ['', '   ', 'key\nheader:value', 'key\0suffix', 'key with spaces']) {
      expect(() => normalizeCredential({ apiKey })).toThrow('Enter a non-empty API key');
    }
    expect(() => normalizeCredential({ apiKey: KEY_A, workspaceId: 'workspace\nheader' })).toThrow('Enter a workspace ID');
  });

  it('does not expose a full key when a very short synthetic key was accepted by validation', async () => {
    const { vault } = vaultFixture();
    const result = await vault.save('A', { apiKey: 'abc' });
    expect(result).not.toHaveProperty('displaySuffix');
  });

  it('keeps parallel owner requests and workspace selections isolated', async () => {
    const { vault } = vaultFixture();
    await Promise.all([vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' }), vault.save('B', { apiKey: KEY_B, workspaceId: 'workspace-B' })]);
    const gate = deferred();
    const a = vault.withCredential('A', async credential => { await gate.promise; return credential; });
    const b = vault.withCredential('B', async credential => { gate.resolve(); return credential; });
    const [resultA, resultB] = await Promise.all([a, b]);
    expect(resultA).toMatchObject({ apiKey: KEY_A, workspaceId: 'workspace-A' });
    expect(resultB).toMatchObject({ apiKey: KEY_B, workspaceId: 'workspace-B' });
  });

  it('preserves an existing key when replacement validation fails', async () => {
    const validate = vi.fn(async () => {});
    const { vault, repository } = vaultFixture(validate);
    await vault.save('A', { apiKey: KEY_A });
    const old = await repository.get('A');
    validate.mockRejectedValueOnce(new ProviderError('CLAUDE_PERMISSION_DENIED'));
    await expect(vault.save('A', { apiKey: KEY_B })).rejects.toMatchObject({ code: 'CLAUDE_PERMISSION_DENIED' });
    expect(await repository.get('A')).toEqual(old);
    expect(await vault.withCredential('A', async credential => credential.apiKey)).toBe(KEY_A);
  });

  it('atomically replaces a key and immediately uses the replacement', async () => {
    const { vault, repository } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A, workspaceId: 'workspace-A' });
    const old = await repository.get('A');
    await vault.save('A', { apiKey: KEY_B });
    const current = await repository.get('A');
    expect(current!.version).not.toBe(old!.version);
    expect(current!.createdAt).toEqual(old!.createdAt);
    expect(current!.workspaceId).toBeNull();
    expect(await vault.withCredential('A', async credential => credential.apiKey)).toBe(KEY_B);
  });

  it('deletes the active secret and stops later calls without touching another owner', async () => {
    const { vault, repository } = vaultFixture();
    await Promise.all([vault.save('A', { apiKey: KEY_A }), vault.save('B', { apiKey: KEY_B })]);
    await vault.delete('A');
    expect(await vault.status('A')).toEqual({ configured: false, status: 'missing' });
    expect(await repository.get('A')).toMatchObject({ encrypted: null, displaySuffix: null, workspaceId: null, validatedAt: null });
    await expect(vault.withCredential('A', async () => 'unreachable')).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
    expect(await vault.withCredential('B', async credential => credential.apiKey)).toBe(KEY_B);
  });

  it.each([false, true])('does not let pending validation restore a deleted key (existing=%s)', async existing => {
    const gate = deferred(), started = deferred();
    let pause = false;
    const { vault } = vaultFixture(async () => { if (pause) { started.resolve(); await gate.promise; } });
    if (existing) await vault.save('A', { apiKey: KEY_A });
    pause = true;
    const saving = vault.save('A', { apiKey: KEY_B });
    await started.promise;
    await vault.delete('A');
    gate.resolve();
    await expect(saving).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
    expect(await vault.hasUsableKey('A')).toBe(false);
  });

  it('rejects stale concurrent replacement instead of silently overwriting the newer one', async () => {
    const gate = deferred(), started = deferred();
    const { vault } = vaultFixture(async candidate => { if (candidate.apiKey === KEY_B) { started.resolve(); await gate.promise; } });
    await vault.save('A', { apiKey: KEY_A });
    const saving = vault.save('A', { apiKey: KEY_B });
    await started.promise;
    const newest = `${KEY_A}-newest`;
    await vault.save('A', { apiKey: newest });
    gate.resolve();
    await expect(saving).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
    expect(await vault.withCredential('A', async credential => credential.apiKey)).toBe(newest);
  });

  it('marks a provider-rejected key unusable but does not treat it as an OAuth failure', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    await expect(vault.withCredential('A', async () => { throw new ProviderError('CLAUDE_KEY_INVALID'); })).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID', status: 400 });
    expect(await vault.status('A')).toMatchObject({ status: 'needs_attention' });
    await expect(vault.withCredential('A', async () => 'unreachable')).rejects.toMatchObject({ code: 'CLAUDE_KEY_NEEDS_ATTENTION' });
  });

  it('does not let a stale provider rejection invalidate a replacement', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const gate = deferred(), started = deferred();
    const pending = vault.withCredential('A', async () => { started.resolve(); await gate.promise; throw new ProviderError('CLAUDE_KEY_INVALID'); });
    await started.promise;
    await vault.save('A', { apiKey: KEY_B });
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID' });
    expect(await vault.hasUsableKey('A')).toBe(true);
    expect(await vault.withCredential('A', async credential => credential.apiKey)).toBe(KEY_B);
  });

  it('does not invalidate a key for billing, permissions, rate limits or network errors', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    for (const code of ['CLAUDE_BILLING_ERROR', 'CLAUDE_PERMISSION_DENIED', 'CLAUDE_RATE_LIMITED', 'CLAUDE_NETWORK_ERROR'] as const) {
      await expect(vault.withCredential('A', async () => { throw new ProviderError(code); })).rejects.toMatchObject({ code });
      expect(await vault.hasUsableKey('A')).toBe(true);
    }
  });

  it('never falls back to an environment key when the owner has no usable key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', KEY_B);
    const { vault } = vaultFixture();
    const operation = vi.fn(async () => 'unreachable');
    await expect(vault.withCredential('A', operation)).rejects.toMatchObject({ code: 'CLAUDE_KEY_REQUIRED' });
    expect(operation).not.toHaveBeenCalled();
  });

  it('does not impose an expiration on stored keys', async () => {
    const { vault, repository } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const record = repository.records.get('A')!;
    record.createdAt = new Date('2000-01-01T00:00:00Z');
    record.updatedAt = record.createdAt;
    record.validatedAt = record.createdAt;
    expect(await vault.hasUsableKey('A')).toBe(true);
    expect(await vault.withCredential('A', async credential => credential.apiKey)).toBe(KEY_A);
  });
});

describe('lazy key validation and connection activity', () => {
  const DAY = 24 * 60 * 60 * 1000;

  function clockFixture() {
    let time = Date.parse('2026-12-29T12:00:00Z');
    const now = () => new Date(time);
    const validate = vi.fn(async (_candidate: CredentialCandidate) => {});
    const { repository, cipher } = vaultFixture();
    const vault = new CredentialVault({ repository, cipher, validate, now });
    return { repository, cipher, vault, validate, now, advance: (milliseconds: number) => { time += milliseconds; } };
  }

  it('reports the exact freshness boundary without making a provider call or writing state', async () => {
    const { vault, validate, now, advance, repository } = clockFixture();
    const saved = await vault.save('A', { apiKey: KEY_A });
    expect(saved).toMatchObject({ validationIntervalMs: DAY, revalidationDue: false,
      revalidationDueAt: new Date(now().getTime() + DAY).toISOString() });
    expect(saved.lastRevalidatedAt).toBeUndefined();
    const before = await repository.get('A');
    advance(DAY - 1);
    expect((await vault.status('A')).revalidationDue).toBe(false);
    advance(1);
    expect((await vault.status('A')).revalidationDue).toBe(true);
    expect(await repository.get('A')).toEqual(before);
    expect(validate).toHaveBeenCalledTimes(1);
    await vault.withCredential('A', async () => 'first');
    const checkTime = now().toISOString();
    advance(1000);
    await vault.withCredential('A', async () => 'second');
    expect(await vault.status('A')).toMatchObject({ revalidationDue: false,
      lastRevalidatedAt: checkTime, lastUsedAt: now().toISOString(), validatedAt: now().toISOString() });
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('reports validation on every use for a zero interval and never schedules invalid keys', async () => {
    const { repository, cipher, validate, now } = clockFixture();
    const vault = new CredentialVault({ repository, cipher, validate, now, validationIntervalMs: 0 });
    expect((await vault.save('A', { apiKey: KEY_A })).revalidationDue).toBe(true);
    await vault.withCredential('A', async () => 'ok');
    expect((await vault.status('A')).revalidationDue).toBe(true);
    validate.mockRejectedValueOnce(new ProviderError('CLAUDE_KEY_INVALID'));
    await expect(vault.withCredential('A', async () => 'no')).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID' });
    const rejected = await vault.status('A');
    expect(rejected).toMatchObject({ status: 'needs_attention', revalidationDue: false,
      lastProviderError: { code: 'CLAUDE_KEY_INVALID', at: now().toISOString() } });
    expect(rejected.revalidationDueAt).toBeUndefined();
  });

  it('ignores arbitrary error codes and preserves the upstream failure when diagnostics are unavailable', async () => {
    const { vault, repository } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    const unknown = Object.assign(new Error(KEY_A), { code: KEY_A });
    await expect(vault.withCredential('A', async () => { throw unknown; })).rejects.toBe(unknown);
    expect((await vault.status('A')).lastProviderError).toBeUndefined();
    vi.spyOn(repository, 'recordFailure').mockRejectedValueOnce(new Error('storage unavailable'));
    const limited = new ProviderError('CLAUDE_RATE_LIMITED');
    await expect(vault.withCredential('A', async () => { throw limited; })).rejects.toBe(limited);
  });

  it('reuses recent successful usage as validation and makes status reads passive', async () => {
    const { vault, repository, validate, advance, now } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    expect((await repository.get('A'))!.lastUsedAt).toBeNull();
    advance(DAY - 1);
    await vault.withCredential('A', async () => 'reply');
    expect(validate).toHaveBeenCalledTimes(1);
    expect(await vault.status('A')).toMatchObject({ validatedAt: now().toISOString(), lastUsedAt: now().toISOString() });
    const beforeRead = await repository.get('A');
    advance(DAY - 1);
    expect(await vault.hasUsableKey('A')).toBe(true);
    await vault.status('A');
    expect(await repository.get('A')).toEqual(beforeRead);
    await vault.withCredential('A', async () => 'another reply');
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('performs a metadata validation on next use after the interval, not in the background', async () => {
    const { vault, repository, validate, advance, now } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    advance(DAY);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(await vault.status('A')).toMatchObject({ configured: true, status: 'ready' });
    expect(validate).toHaveBeenCalledTimes(1);
    const order: string[] = [];
    validate.mockImplementationOnce(async () => { order.push('validate'); });
    await vault.withCredential('A', async () => { order.push('operation'); });
    expect(order).toEqual(['validate', 'operation']);
    expect(validate).toHaveBeenCalledTimes(2);
    expect((await repository.get('A'))!.validatedAt).toEqual(now());
  });

  it('lets the operator configure the revalidation interval without expiring connections', async () => {
    const { repository, cipher, validate, now, advance } = clockFixture();
    const vault = new CredentialVault({ repository, cipher, validate, now, validationIntervalMs: 1000 });
    await vault.save('A', { apiKey: KEY_A });
    advance(999);
    await vault.withCredential('A', async () => 'reply');
    expect(validate).toHaveBeenCalledTimes(1);
    advance(1000);
    await vault.withCredential('A', async () => 'reply');
    expect(validate).toHaveBeenCalledTimes(2);
    expect(await vault.hasUsableKey('A')).toBe(true);
    for (const validationIntervalMs of [-1, Infinity, NaN]) {
      expect(() => new CredentialVault({ repository, cipher, validate, validationIntervalMs })).toThrow('nonnegative number');
    }
  });

  it('supports explicit validation before every use without disabling the connection', async () => {
    const { repository, cipher, validate, now } = clockFixture();
    const vault = new CredentialVault({ repository, cipher, validate, now, validationIntervalMs: 0 });
    await vault.save('A', { apiKey: KEY_A });
    await vault.withCredential('A', async () => 'first');
    await vault.withCredential('A', async () => 'second');
    expect(validate).toHaveBeenCalledTimes(3);
    expect(await vault.hasUsableKey('A')).toBe(true);
  });

  it('shares one stale-key validation between simultaneous uses of the same revision', async () => {
    const { vault, validate, advance } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    advance(DAY);
    const started = deferred(), gate = deferred();
    validate.mockImplementationOnce(async () => { started.resolve(); await gate.promise; });
    const first = vault.withCredential('A', async () => 'first');
    await started.promise;
    const second = vault.withCredential('A', async () => 'second');
    await Promise.resolve();
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual(['first', 'second']);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('does not mix validation flights from different connection owners', async () => {
    const { vault, validate, advance } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    await vault.save('B', { apiKey: KEY_B });
    advance(DAY);
    const gate = deferred(), started = deferred();
    validate.mockImplementation(async candidate => { if (candidate.apiKey === KEY_A) { started.resolve(); await gate.promise; } });
    const a = vault.withCredential('A', async () => 'A');
    await started.promise;
    expect(await vault.withCredential('B', async () => 'B')).toBe('B');
    gate.resolve();
    expect(await a).toBe('A');
    expect(validate).toHaveBeenCalledTimes(4);
  });

  it('marks a key rejected during lazy validation and never dispatches the user operation', async () => {
    const { vault, repository, validate, advance } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    advance(DAY);
    validate.mockRejectedValueOnce(new ProviderError('CLAUDE_KEY_INVALID'));
    const operation = vi.fn(async () => 'unreachable');
    await expect(vault.withCredential('A', operation)).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID' });
    expect(operation).not.toHaveBeenCalled();
    expect((await repository.get('A'))!.lastUsedAt).toBeNull();
    expect(await vault.status('A')).toMatchObject({ status: 'needs_attention' });
    await expect(vault.withCredential('A', operation)).rejects.toMatchObject({ code: 'CLAUDE_KEY_NEEDS_ATTENTION' });
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it.each(['CLAUDE_RATE_LIMITED', 'CLAUDE_BILLING_ERROR', 'CLAUDE_PERMISSION_DENIED', 'CLAUDE_NETWORK_ERROR', 'CLAUDE_UNAVAILABLE'] as const)(
    'keeps a stale key for retry after %s without recording false validation or usage', async code => {
      const { vault, repository, validate, advance } = clockFixture();
      await vault.save('A', { apiKey: KEY_A });
      const before = await repository.get('A');
      advance(DAY);
      validate.mockRejectedValueOnce(new ProviderError(code));
      const operation = vi.fn(async () => 'reply');
      await expect(vault.withCredential('A', operation)).rejects.toMatchObject({ code });
      expect(await repository.get('A')).toEqual({ ...before, lastProviderError: { code, at: new Date(before!.validatedAt!.getTime() + DAY) } });
      expect(operation).not.toHaveBeenCalled();
      await expect(vault.withCredential('A', operation)).resolves.toBe('reply');
      expect(validate).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['replace', 'delete'] as const)('does not dispatch stale work after a concurrent %s during validation', async action => {
    const { vault, validate, advance } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    advance(DAY);
    const started = deferred(), gate = deferred();
    validate.mockImplementationOnce(async () => { started.resolve(); await gate.promise; });
    const operation = vi.fn(async () => 'unreachable');
    const work = vault.withCredential('A', operation);
    await started.promise;
    if (action === 'replace') await vault.save('A', { apiKey: KEY_B });
    else await vault.delete('A');
    gate.resolve();
    await expect(work).rejects.toMatchObject({ code: 'CREDENTIAL_CHANGED' });
    expect(operation).not.toHaveBeenCalled();
    expect(await vault.status('A')).toMatchObject({ status: action === 'replace' ? 'ready' : 'missing' });
  });

  it('does not let a stale validation rejection invalidate a newly saved revision', async () => {
    const { vault, validate, advance } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    advance(DAY);
    const started = deferred(), gate = deferred();
    validate.mockImplementationOnce(async () => { started.resolve(); await gate.promise; throw new ProviderError('CLAUDE_KEY_INVALID'); });
    const work = vault.withCredential('A', async () => 'unreachable');
    await started.promise;
    await vault.save('A', { apiKey: KEY_B });
    gate.resolve();
    await expect(work).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID' });
    expect(await vault.withCredential('A', async credential => credential.apiKey)).toBe(KEY_B);
  });

  it('does not let a delayed successful call heal a rejected revision or record activity for its replacement', async () => {
    const { vault, repository, advance } = clockFixture();
    await vault.save('A', { apiKey: KEY_A });
    const started = deferred(), gate = deferred();
    const pending = vault.withCredential('A', async () => { started.resolve(); await gate.promise; return 'answer'; });
    await started.promise;
    await expect(vault.withCredential('A', async () => { throw new ProviderError('CLAUDE_KEY_INVALID'); })).rejects.toMatchObject({ code: 'CLAUDE_KEY_INVALID' });
    advance(1000);
    gate.resolve();
    expect(await pending).toBe('answer');
    expect(await vault.status('A')).toMatchObject({ status: 'needs_attention' });
    expect((await repository.get('A'))!.lastUsedAt).toBeNull();
    await vault.save('A', { apiKey: KEY_B });
    const started2 = deferred(), gate2 = deferred();
    const pending2 = vault.withCredential('A', async () => { started2.resolve(); await gate2.promise; });
    await started2.promise;
    await vault.save('A', { apiKey: KEY_A });
    gate2.resolve();
    await pending2;
    expect((await repository.get('A'))!.lastUsedAt).toBeNull();
  });
});
