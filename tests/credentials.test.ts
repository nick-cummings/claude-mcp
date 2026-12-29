import { describe, expect, it, vi, afterEach } from 'vitest';
import { CredentialCipher, CredentialVault, normalizeCredential } from '../src/credentials/index.js';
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
    const validate = vi.fn(async () => {});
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
