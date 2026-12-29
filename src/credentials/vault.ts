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

function publicStatus(record: CredentialRecord | null): CredentialStatus {
  if (!record || record.status === 'missing') return { configured: false, status: 'missing' };
  return {
    configured: true,
    status: record.status,
    ...(record.displaySuffix ? { displaySuffix: record.displaySuffix } : {}),
    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
    updatedAt: record.updatedAt.toISOString(),
    ...(record.validatedAt ? { validatedAt: record.validatedAt.toISOString() } : {}),
  };
}

export type CredentialVaultOptions = {
  repository: CredentialRepository;
  cipher: CredentialCipher;
  validate: CredentialValidator;
};

export class CredentialVault {
  readonly #repository: CredentialRepository;
  readonly #cipher: CredentialCipher;
  readonly #validate: CredentialValidator;

  constructor(options: CredentialVaultOptions) {
    this.#repository = options.repository;
    this.#cipher = options.cipher;
    this.#validate = options.validate;
  }

  async status(ownerId: string): Promise<CredentialStatus> { return publicStatus(await this.#repository.get(ownerId)); }

  async hasUsableKey(ownerId: string): Promise<boolean> { return (await this.status(ownerId)).status === 'ready'; }

  async save(ownerId: string, supplied: CredentialCandidate): Promise<CredentialStatus> {
    const candidate = normalizeCredential(supplied);
    const previous = await this.#repository.get(ownerId);
    // A metadata request validates access without generating a billed completion.
    await this.#validate(candidate);
    const now = new Date(), version = randomUUID();
    const record: CredentialRecord = {
      ownerId, version, status: 'ready', encrypted: this.#cipher.seal(ownerId, version, candidate),
      // Never expose a complete short test/invalid key as the UI hint.
      displaySuffix: candidate.apiKey.length > 4 ? candidate.apiKey.slice(-4) : '',
      workspaceId: candidate.workspaceId ?? null,
      createdAt: previous?.createdAt ?? now, updatedAt: now, validatedAt: now,
    };
    if (!await this.#repository.compareAndSet(record, previous?.version ?? null)) throw new CredentialError('CREDENTIAL_CHANGED');
    return publicStatus(record);
  }

  async delete(ownerId: string): Promise<void> { await this.#repository.remove(ownerId); }

  /** Backend-only access. Callers must resolve ownerId from a verified identity. */
  async withCredential<T>(ownerId: string, operation: (credential: StoredCredential) => Promise<T>): Promise<T> {
    const record = await this.#repository.get(ownerId);
    if (!record || record.status === 'missing' || !record.encrypted) throw new CredentialError('CLAUDE_KEY_REQUIRED');
    if (record.status !== 'ready') throw new CredentialError('CLAUDE_KEY_NEEDS_ATTENTION');
    const credential = this.#cipher.open(ownerId, record.version, record.workspaceId ?? undefined, record.encrypted);
    try {
      return await operation({ ...credential, version: record.version });
    } catch (error) {
      // A provider-authentication error is distinct from our OAuth token errors.
      // Match only our provider wrapper's explicit marker, never error text.
      if (error instanceof Error && 'invalidCredential' in error && error.invalidCredential === true) {
        await this.#repository.markNeedsAttention(ownerId, record.version);
      }
      throw error;
    }
  }
}
