import { randomUUID } from 'node:crypto';
import type { Pool, QueryResultRow } from 'pg';
import { isProviderCode, type ProviderErrorCode } from '../claude/errors.js';
import { CredentialError } from './errors.js';
import type { CredentialRecord, CredentialRepository, CredentialState } from './types.js';

/** Additive connection-owned storage. Legacy account tables are left untouched. */
export const CREDENTIALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS relay_credentials (
  owner_id TEXT PRIMARY KEY REFERENCES relay_connections(id) ON DELETE CASCADE,
  credential_version UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready', 'needs_attention', 'missing')),
  encryption_key_id TEXT,
  ciphertext TEXT,
  iv TEXT,
  auth_tag TEXT,
  display_suffix TEXT,
  workspace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  validated_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  CHECK (
    (status = 'missing' AND encryption_key_id IS NULL AND ciphertext IS NULL AND iv IS NULL AND auth_tag IS NULL AND display_suffix IS NULL AND workspace_id IS NULL AND validated_at IS NULL)
    OR
    (status <> 'missing' AND encryption_key_id IS NOT NULL AND ciphertext IS NOT NULL AND iv IS NOT NULL AND auth_tag IS NOT NULL AND display_suffix IS NOT NULL AND validated_at IS NOT NULL)
  )
);
ALTER TABLE relay_credentials
  ADD COLUMN IF NOT EXISTS last_revalidated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_provider_error TEXT,
  ADD COLUMN IF NOT EXISTS last_provider_error_at TIMESTAMPTZ;

-- Keep revision-bound diagnostics correct when an older M2 application writes
-- to this additive schema after a rollback. Old writers replace the revision
-- or mark the row missing without knowing about these three new columns.
-- Installing/rerunning this migration does not rewrite existing history.
CREATE OR REPLACE FUNCTION relay_reset_credential_diagnostics()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $relay_diagnostics$
BEGIN
  IF NEW.credential_version IS DISTINCT FROM OLD.credential_version
     OR NEW.status = 'missing' THEN
    NEW.last_revalidated_at := NULL;
    NEW.last_provider_error := NULL;
    NEW.last_provider_error_at := NULL;
  END IF;
  RETURN NEW;
END;
$relay_diagnostics$;

CREATE OR REPLACE TRIGGER relay_credentials_reset_diagnostics
BEFORE UPDATE OF credential_version, status ON relay_credentials
FOR EACH ROW
EXECUTE FUNCTION relay_reset_credential_diagnostics();
`;

interface Row extends QueryResultRow {
  owner_id: string;
  credential_version: string;
  status: CredentialState;
  encryption_key_id: string | null;
  ciphertext: string | null;
  iv: string | null;
  auth_tag: string | null;
  display_suffix: string | null;
  workspace_id: string | null;
  created_at: Date;
  updated_at: Date;
  validated_at: Date | null;
  last_used_at: Date | null;
  last_revalidated_at: Date | null;
  last_provider_error: string | null;
  last_provider_error_at: Date | null;
}

export class PostgresCredentialRepository implements CredentialRepository {
  readonly #database: Pick<Pool, 'query'>;

  constructor(database: Pick<Pool, 'query'>) { this.#database = database; }

  async get(ownerId: string): Promise<CredentialRecord | null> {
    try {
      const result = await this.#database.query<Row>('SELECT * FROM relay_credentials WHERE owner_id = $1', [ownerId]);
      const row = result.rows[0];
      if (!row) return null;
      return {
        ownerId: row.owner_id, version: row.credential_version, status: row.status,
        encrypted: row.status === 'missing' ? null : {
          keyId: row.encryption_key_id!, ciphertext: row.ciphertext!, iv: row.iv!, tag: row.auth_tag!,
        },
        displaySuffix: row.display_suffix, workspaceId: row.workspace_id,
        createdAt: row.created_at, updatedAt: row.updated_at, validatedAt: row.validated_at, lastUsedAt: row.last_used_at,
        lastRevalidatedAt: row.last_revalidated_at,
        lastProviderError: isProviderCode(row.last_provider_error) && row.last_provider_error_at
          ? { code: row.last_provider_error, at: row.last_provider_error_at } : null,
      };
    } catch { throw new CredentialError('CREDENTIAL_STORAGE_UNAVAILABLE'); }
  }

  async compareAndSet(record: CredentialRecord, expectedVersion: string | null): Promise<boolean> {
    try {
      const encrypted = record.encrypted;
      const result = await this.#database.query(`
        WITH active_owner AS (
          SELECT id FROM relay_connections WHERE id = $1 AND revoked_at IS NULL FOR UPDATE
        )
        INSERT INTO relay_credentials
          (owner_id, credential_version, status, encryption_key_id, ciphertext, iv, auth_tag, display_suffix, workspace_id, created_at, updated_at, validated_at, last_used_at)
        SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13 FROM active_owner WHERE true
        ON CONFLICT (owner_id) DO UPDATE SET
          credential_version = EXCLUDED.credential_version, status = EXCLUDED.status,
          encryption_key_id = EXCLUDED.encryption_key_id, ciphertext = EXCLUDED.ciphertext,
          iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag, display_suffix = EXCLUDED.display_suffix,
          workspace_id = EXCLUDED.workspace_id, updated_at = EXCLUDED.updated_at, validated_at = EXCLUDED.validated_at, last_used_at = EXCLUDED.last_used_at,
          last_revalidated_at = NULL, last_provider_error = NULL, last_provider_error_at = NULL
        WHERE relay_credentials.credential_version = $14
        RETURNING owner_id`, [record.ownerId, record.version, record.status,
        encrypted?.keyId ?? null, encrypted?.ciphertext ?? null, encrypted?.iv ?? null, encrypted?.tag ?? null,
        record.displaySuffix, record.workspaceId, record.createdAt, record.updatedAt, record.validatedAt, record.lastUsedAt, expectedVersion]);
      return result.rowCount === 1;
    } catch { throw new CredentialError('CREDENTIAL_STORAGE_UNAVAILABLE'); }
  }

  async remove(ownerId: string): Promise<void> {
    try {
      // Keep only a non-secret revision so a save already being validated cannot
      // resurrect the deleted key. Active ciphertext is removed in this transaction.
      await this.#database.query(`
        INSERT INTO relay_credentials (owner_id, credential_version, status)
        VALUES ($1, $2, 'missing')
        ON CONFLICT (owner_id) DO UPDATE SET
          credential_version = EXCLUDED.credential_version, status = 'missing',
          encryption_key_id = NULL, ciphertext = NULL, iv = NULL, auth_tag = NULL,
          display_suffix = NULL, workspace_id = NULL, validated_at = NULL, last_used_at = NULL,
          last_revalidated_at = NULL, last_provider_error = NULL, last_provider_error_at = NULL, updated_at = now()`, [ownerId, randomUUID()]);
    } catch { throw new CredentialError('CREDENTIAL_STORAGE_UNAVAILABLE'); }
  }

  async recordFailure(ownerId: string, version: string, code: ProviderErrorCode, at: Date): Promise<void> {
    if (!isProviderCode(code)) return;
    try {
      // Only a definitive rejection changes key state. Guard delayed failures by revision.
      await this.#database.query(`UPDATE relay_credentials SET
        last_provider_error = $3, last_provider_error_at = $4,
        status = CASE WHEN $3 = 'CLAUDE_KEY_INVALID' THEN 'needs_attention' ELSE status END,
        updated_at = CASE WHEN $3 = 'CLAUDE_KEY_INVALID' THEN now() ELSE updated_at END
        WHERE owner_id = $1 AND credential_version = $2 AND status = 'ready'
        AND ($3 = 'CLAUDE_KEY_INVALID' OR last_provider_error_at IS NULL OR last_provider_error_at <= $4)`,
      [ownerId, version, code, at]);
    } catch { throw new CredentialError('CREDENTIAL_STORAGE_UNAVAILABLE'); }
  }

  async recordValidation(ownerId: string, version: string, at: Date): Promise<boolean> {
    try {
      const result = await this.#database.query(`UPDATE relay_credentials
        SET validated_at = GREATEST(validated_at, $3::timestamptz),
            last_revalidated_at = GREATEST(last_revalidated_at, $3::timestamptz)
        WHERE owner_id = $1 AND credential_version = $2 AND status = 'ready'
        RETURNING owner_id`, [ownerId, version, at]);
      return result.rowCount === 1;
    } catch { throw new CredentialError('CREDENTIAL_STORAGE_UNAVAILABLE'); }
  }

  async recordSuccess(ownerId: string, version: string, at: Date): Promise<boolean> {
    try {
      // A slow success must never resurrect a deleted/replaced key or heal a
      // later 401 for this revision. Only a validated replacement resets status.
      const result = await this.#database.query(`UPDATE relay_credentials
        SET validated_at = GREATEST(validated_at, $3::timestamptz),
            last_used_at = GREATEST(last_used_at, $3::timestamptz)
        WHERE owner_id = $1 AND credential_version = $2 AND status = 'ready'
        RETURNING owner_id`, [ownerId, version, at]);
      return result.rowCount === 1;
    } catch { throw new CredentialError('CREDENTIAL_STORAGE_UNAVAILABLE'); }
  }
}
