export type CredentialCandidate = {
  apiKey: string;
  workspaceId?: string;
};

export type CredentialState = 'ready' | 'needs_attention' | 'missing';

/** Safe to return to the signed-in account page. Never includes a secret. */
export type CredentialStatus = {
  configured: boolean;
  status: CredentialState;
  displaySuffix?: string;
  workspaceId?: string;
  updatedAt?: string;
  validatedAt?: string;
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
};

export type StoredCredential = CredentialCandidate & { version: string };

export interface CredentialRepository {
  get(ownerId: string): Promise<CredentialRecord | null>;
  compareAndSet(record: CredentialRecord, expectedVersion: string | null): Promise<boolean>;
  remove(ownerId: string): Promise<void>;
  markNeedsAttention(ownerId: string, version: string): Promise<void>;
}

export type CredentialValidator = (candidate: CredentialCandidate) => Promise<void>;
