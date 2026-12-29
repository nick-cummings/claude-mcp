import type { ProviderErrorCode } from '../src/claude/errors.js';
import { randomUUID } from 'node:crypto';
import { CredentialCipher, CredentialVault, type CredentialRecord, type CredentialRepository, type CredentialValidator } from '../src/credentials/index.js';

export const KEY_A = 'test-only-anthropic-key-for-owner-A-aaaa';
export const KEY_B = 'test-only-anthropic-key-for-owner-B-bbbb';
export const ENCRYPTION_KEY = Buffer.alloc(32, 41).toString('base64');

export class MemoryCredentialRepository implements CredentialRepository {
  readonly records = new Map<string, CredentialRecord>();

  async get(ownerId: string) { return structuredClone(this.records.get(ownerId) ?? null); }

  async compareAndSet(record: CredentialRecord, expectedVersion: string | null) {
    const previous = this.records.get(record.ownerId);
    if ((previous?.version ?? null) !== expectedVersion) return false;
    this.records.set(record.ownerId, structuredClone(record));
    return true;
  }

  async remove(ownerId: string) {
    const now = new Date();
    this.records.set(ownerId, {
      ownerId, version: randomUUID(), status: 'missing', encrypted: null, displaySuffix: null,
      workspaceId: null, createdAt: this.records.get(ownerId)?.createdAt ?? now, updatedAt: now, validatedAt: null, lastUsedAt: null, lastRevalidatedAt: null, lastProviderError: null,
    });
  }

  async recordFailure(ownerId: string, version: string, code: ProviderErrorCode, at: Date) {
    const record = this.records.get(ownerId);
    if (record?.version !== version || record.status !== 'ready') return;
    if (code === 'CLAUDE_KEY_INVALID') record.status = 'needs_attention';
    else if (record.lastProviderError && record.lastProviderError.at > at) return;
    record.lastProviderError = { code, at };
  }

  async recordValidation(ownerId: string, version: string, at: Date) {
    const record = this.records.get(ownerId);
    if (record?.version !== version || record.status !== 'ready') return false;
    record.validatedAt = new Date(Math.max(record.validatedAt?.getTime() ?? 0, at.getTime()));
    record.lastRevalidatedAt = new Date(Math.max(record.lastRevalidatedAt?.getTime() ?? 0, at.getTime()));
    return true;
  }

  async recordSuccess(ownerId: string, version: string, at: Date) {
    const record = this.records.get(ownerId);
    if (record?.version !== version || record.status !== 'ready') return false;
    record.validatedAt = new Date(Math.max(record.validatedAt?.getTime() ?? 0, at.getTime()));
    record.lastUsedAt = new Date(Math.max(record.lastUsedAt?.getTime() ?? 0, at.getTime()));
    return true;
  }
}

export function vaultFixture(validate: CredentialValidator = async () => {}) {
  const repository = new MemoryCredentialRepository();
  const cipher = new CredentialCipher({ activeKeyId: 'v1', keys: { v1: ENCRYPTION_KEY } });
  return { repository, cipher, vault: new CredentialVault({ repository, cipher, validate }) };
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
