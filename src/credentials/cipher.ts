import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { CredentialError } from './errors.js';
import type { CredentialCandidate, EncryptedCredential } from './types.js';

export type CredentialCipherOptions = {
  activeKeyId: string;
  /** Base64-encoded, independently generated 32-byte keys, managed outside PostgreSQL. */
  keys: Record<string, string>;
};

/** Standard AES-256-GCM through Node/OpenSSL; no application-designed cipher. */
export class CredentialCipher {
  readonly #activeKeyId: string;
  readonly #keys: ReadonlyMap<string, Buffer>;

  constructor(options: CredentialCipherOptions) {
    const keys = new Map<string, Buffer>();
    for (const [id, encoded] of Object.entries(options.keys)) {
      const key = Buffer.from(encoded, 'base64');
      if (!id || key.length !== 32 || key.toString('base64') !== encoded) {
        throw new Error('Credential encryption keys must be canonical base64 encodings of 32 random bytes.');
      }
      keys.set(id, key);
    }
    if (!keys.has(options.activeKeyId)) throw new Error('The active credential encryption key is not configured.');
    this.#activeKeyId = options.activeKeyId;
    this.#keys = keys;
  }

  #aad(ownerId: string, version: string, workspaceId: string | undefined, keyId: string): Buffer {
    return Buffer.from(JSON.stringify(['claude-mcp-credential-v1', ownerId, version, workspaceId ?? null, keyId]));
  }

  seal(ownerId: string, version: string, candidate: CredentialCandidate): EncryptedCredential {
    const key = this.#keys.get(this.#activeKeyId)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(this.#aad(ownerId, version, candidate.workspaceId, this.#activeKeyId));
    const ciphertext = Buffer.concat([cipher.update(candidate.apiKey, 'utf8'), cipher.final()]);
    return {
      keyId: this.#activeKeyId,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }

  open(ownerId: string, version: string, workspaceId: string | undefined, encrypted: EncryptedCredential): CredentialCandidate {
    try {
      const key = this.#keys.get(encrypted.keyId);
      if (!key) throw new Error('Unavailable key.');
      const iv = Buffer.from(encrypted.iv, 'base64');
      const tag = Buffer.from(encrypted.tag, 'base64');
      if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid encrypted record.');
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(this.#aad(ownerId, version, workspaceId, encrypted.keyId));
      decipher.setAuthTag(tag);
      const apiKey = Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, 'base64')), decipher.final()]).toString('utf8');
      return { apiKey, ...(workspaceId ? { workspaceId } : {}) };
    } catch {
      // Neither encryption errors nor keys become loggable error causes.
      throw new CredentialError('CREDENTIAL_STORAGE_UNAVAILABLE');
    }
  }
}
