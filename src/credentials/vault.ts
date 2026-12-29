import { ProviderError, isProviderCode } from '../claude/errors.js';
import { randomUUID } from 'node:crypto';
import { CredentialCipher } from './cipher.js';
import { CredentialError } from './errors.js';
import type { CredentialCandidate, CredentialRecord, CredentialRepository, CredentialStatus, CredentialValidator, StoredCredential } from './types.js';

export function normalizeCredential(candidate: CredentialCandidate): CredentialCandidate {
  // Whitespace around pasted keys is harmless. Internal whitespace or non-ASCII
  // controls cannot be transmitted safely as HTTP credentials. Prefixes may change.
  const apiKey = typeof candidate.apiKey === 'string' ? candidate.apiKey.trim() : '';
  if (!apiKey || /[^\x21-\x7e]/u.test(apiKey)) throw new CredentialError('CLAUDE_KEY_FORMAT_INVALID');
  const workspaceId = candidate.workspaceId?.trim();
  if (workspaceId && /[^\x21-\x7e]/u.test(workspaceId)) throw new CredentialError('CLAUDE_WORKSPACE_FORMAT_INVALID');
  return { apiKey, ...(workspaceId ? { workspaceId } : {}) };
}

function validationDue(record: CredentialRecord, now: number, intervalMs: number): boolean {
  return intervalMs === 0 || !record.validatedAt || now - record.validatedAt.getTime() >= intervalMs;
}

function publicStatus(record: CredentialRecord | null, now: number, intervalMs: number): CredentialStatus {
  if (!record || record.status === 'missing') return { configured: false, status: 'missing' };
  const dueAt = record.validatedAt ? new Date(record.validatedAt.getTime() + intervalMs) : null;
  return {
    configured: true,
    validationIntervalMs: intervalMs,
    revalidationDue: record.status === 'ready' && validationDue(record, now, intervalMs),
    ...(record.status === 'ready' && dueAt && Number.isFinite(dueAt.getTime()) ? { revalidationDueAt: dueAt.toISOString() } : {}),
    ...(record.lastRevalidatedAt ? { lastRevalidatedAt: record.lastRevalidatedAt.toISOString() } : {}),
    ...(record.lastProviderError ? { lastProviderError: {
      code: record.lastProviderError.code, at: record.lastProviderError.at.toISOString(),
    } } : {}),
    status: record.status,
    ...(record.displaySuffix ? { displaySuffix: record.displaySuffix } : {}),
    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
    updatedAt: record.updatedAt.toISOString(),
    ...(record.validatedAt ? { validatedAt: record.validatedAt.toISOString() } : {}),
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt.toISOString() } : {}),
  };
}

export type CredentialVaultOptions = {
  repository: CredentialRepository;
  cipher: CredentialCipher;
  validate: CredentialValidator;
  /** Revalidate on the next use after this interval; zero checks each use. Not key expiry. */
  validationIntervalMs?: number;
  now?: () => Date;
};

export class CredentialVault {
  readonly #repository: CredentialRepository;
  readonly #cipher: CredentialCipher;
  readonly #validate: CredentialValidator;
  readonly #validationIntervalMs: number;
  readonly #now: () => Date;
  readonly #validations = new Map<string, Promise<void>>();

  constructor(options: CredentialVaultOptions) {
    this.#repository = options.repository;
    this.#cipher = options.cipher;
    this.#validate = options.validate;
    this.#validationIntervalMs = options.validationIntervalMs ?? 24 * 60 * 60 * 1000;
    if (!Number.isFinite(this.#validationIntervalMs) || this.#validationIntervalMs < 0) {
      throw new Error('The key-validation interval must be a nonnegative number of milliseconds.');
    }
    this.#now = options.now ?? (() => new Date());
  }

  async status(ownerId: string): Promise<CredentialStatus> {
    return publicStatus(await this.#repository.get(ownerId), this.#now().getTime(), this.#validationIntervalMs);
  }

  async hasUsableKey(ownerId: string): Promise<boolean> { return (await this.status(ownerId)).status === 'ready'; }

  async save(ownerId: string, supplied: CredentialCandidate): Promise<CredentialStatus> {
    const candidate = normalizeCredential(supplied);
    const previous = await this.#repository.get(ownerId);
    // A metadata request validates access without generating a billed completion.
    await this.#validate(candidate);
    const now = this.#now(), version = randomUUID();
    const record: CredentialRecord = {
      ownerId, version, status: 'ready', encrypted: this.#cipher.seal(ownerId, version, candidate),
      // Never expose a complete short test/invalid key as the UI hint.
      displaySuffix: candidate.apiKey.length > 4 ? candidate.apiKey.slice(-4) : '',
      workspaceId: candidate.workspaceId ?? null,
      createdAt: previous?.createdAt ?? now, updatedAt: now, validatedAt: now, lastUsedAt: null,
      lastRevalidatedAt: null, lastProviderError: null,
    };
    if (!await this.#repository.compareAndSet(record, previous?.version ?? null)) throw new CredentialError('CREDENTIAL_CHANGED');
    return publicStatus(record, now.getTime(), this.#validationIntervalMs);
  }

  async delete(ownerId: string): Promise<void> { await this.#repository.remove(ownerId); }

  async #revalidate(record: CredentialRecord, credential: CredentialCandidate): Promise<void> {
    if (!validationDue(record, this.#now().getTime(), this.#validationIntervalMs)) return;
    const flightId = JSON.stringify([record.ownerId, record.version]);
    let pending = this.#validations.get(flightId);
    if (!pending) {
      pending = (async () => {
        await this.#validate(credential);
        if (!await this.#repository.recordValidation(record.ownerId, record.version, this.#now())) {
          throw new CredentialError('CREDENTIAL_CHANGED');
        }
      })();
      this.#validations.set(flightId, pending);
    }
    try { await pending; }
    finally { if (this.#validations.get(flightId) === pending) this.#validations.delete(flightId); }
    // Another request can delete, replace or reject this credential while the
    // metadata request is running. Never dispatch the waiting user operation
    // with that stale credential after observing such a change.
    const current = await this.#repository.get(record.ownerId);
    if (!current || current.version !== record.version || current.status === 'missing') throw new CredentialError('CREDENTIAL_CHANGED');
    if (current.status !== 'ready') throw new CredentialError('CLAUDE_KEY_NEEDS_ATTENTION');
  }

  /** Backend-only access. Resolve ownerId from a verified connection credential. */
  async withCredential<T>(ownerId: string, operation: (credential: StoredCredential) => Promise<T>): Promise<T> {
    const record = await this.#repository.get(ownerId);
    if (!record || record.status === 'missing' || !record.encrypted) throw new CredentialError('CLAUDE_KEY_REQUIRED');
    if (record.status !== 'ready') throw new CredentialError('CLAUDE_KEY_NEEDS_ATTENTION');
    const credential = this.#cipher.open(ownerId, record.version, record.workspaceId ?? undefined, record.encrypted);
    try {
      await this.#revalidate(record, credential);
      const result = await operation({ ...credential, version: record.version });
      await this.#repository.recordSuccess(ownerId, record.version, this.#now());
      return result;
    } catch (error) {
      // A provider-authentication error is distinct from our OAuth token errors.
      // Match only our provider wrapper's explicit marker, never error text.
      if (error instanceof ProviderError && isProviderCode(error.code)) {
        const write = this.#repository.recordFailure(ownerId, record.version, error.code, this.#now());
        if (error.invalidCredential) await write;
        else await write.catch(() => {}); // Diagnostics must not mask a transient provider error.
      }
      throw error;
    }
  }
}
