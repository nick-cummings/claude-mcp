import type { ProviderErrorCode } from '../claude/errors.js';

export type CredentialCandidate = {
  apiKey: string;
  workspaceId?: string;
};

export type CredentialState = 'ready' | 'needs_attention' | 'missing';

/** Safe to return to the connection settings page. Never includes a secret. */
export type CredentialStatus = {
  configured: boolean;
  status: CredentialState;
  displaySuffix?: string;
  workspaceId?: string;
  updatedAt?: string;
  validatedAt?: string;
  lastUsedAt?: string;
  lastRevalidatedAt?: string;
  lastProviderError?: { code: ProviderErrorCode; at: string };
  validationIntervalMs?: number;
  revalidationDue?: boolean;
  revalidationDueAt?: string;
};

export type EncryptedCredential = {
  keyId: string;
  iv: string;
  tag: string;
  ciphertext: string;
};

export type CredentialRecord = {
  ownerId: string;
  version: string;
  status: CredentialState;
  encrypted: EncryptedCredential | null;
  displaySuffix: string | null;
  workspaceId: string | null;
  createdAt: Date;
  updatedAt: Date;
  validatedAt: Date | null;
  lastUsedAt: Date | null;
  lastRevalidatedAt: Date | null;
  lastProviderError: { code: ProviderErrorCode; at: Date } | null;
};

export type StoredCredential = CredentialCandidate & { version: string };

export interface CredentialRepository {
  get(ownerId: string): Promise<CredentialRecord | null>;
  compareAndSet(record: CredentialRecord, expectedVersion: string | null): Promise<boolean>;
  remove(ownerId: string): Promise<void>;
  recordFailure(ownerId: string, version: string, code: ProviderErrorCode, at: Date): Promise<void>;
  /** A metadata check does not count as user activity. Both writes are revision guarded. */
  recordValidation(ownerId: string, version: string, at: Date): Promise<boolean>;
  recordSuccess(ownerId: string, version: string, at: Date): Promise<boolean>;
}

export type CredentialValidator = (candidate: CredentialCandidate) => Promise<void>;
