import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { CredentialCipherOptions } from '../credentials/index.js';
import type { JobRef } from './store.js';

type Purpose = 'input' | 'checkpoint' | 'output';

// Derive separate keys from the existing operator-managed ring. Each record
// is bound to its connection, grant, job, operation and stage.
export class JobCipher {
  readonly #keys = new Map<string, Buffer>();
  readonly #active: string;
  readonly #fingerprint: Buffer;

  constructor({ keys, activeKeyId }: CredentialCipherOptions) {
    for (const [id, value] of Object.entries(keys)) {
      const key = Buffer.from(value, 'base64');
      if (key.length !== 32 || key.toString('base64') !== value) throw new Error('Invalid encryption configuration.');
      this.#keys.set(id, Buffer.from(hkdfSync('sha256', key, '', 'claude-mcp/job-content/v1', 32)));
    }
    if (!this.#keys.has(activeKeyId)) throw new Error('Active key unavailable.');
    this.#active = activeKeyId;
    this.#fingerprint = Buffer.from(hkdfSync('sha256', Buffer.from(keys[activeKeyId]!, 'base64'), '', 'claude-mcp/job-fingerprint/v1', 32));
  }

  fingerprint(ref: JobRef, tool: string, args: unknown) {
    return createHmac('sha256', this.#fingerprint)
      .update(JSON.stringify([ref.owner, ref.grant, ref.id, tool, args])).digest('hex');
  }

  #aad(ref: JobRef, tool: string, purpose: Purpose, keyId: string) {
    return Buffer.from(JSON.stringify(['relay-job-v1', ref.owner, ref.grant, ref.id, tool, purpose, keyId]));
  }

  seal(ref: JobRef, tool: string, purpose: Purpose, data: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#keys.get(this.#active)!, iv);
    cipher.setAAD(this.#aad(ref, tool, purpose, this.#active));
    const bytes = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return JSON.stringify([this.#active, iv.toString('base64'), cipher.getAuthTag().toString('base64'), bytes.toString('base64')]);
  }

  open<T>(ref: JobRef, tool: string, purpose: Purpose, value: string): T {
    const [id, nonce, tag, bytes] = JSON.parse(value) as [string, string, string, string];
    const key = this.#keys.get(id);
    if (!key) throw new Error('Job key unavailable.');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), { authTagLength: 16 });
    decipher.setAAD(this.#aad(ref, tool, purpose, id));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(bytes, 'base64'), decipher.final()]).toString('utf8')) as T;
  }
}
