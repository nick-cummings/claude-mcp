/**
 * Exact credential-write SQL from M2 commit
 * 36325f4a5a1ffee190035add37f6f11e3774746a (the M2.1 PR base).
 * Sources: src/credentials/repository.ts compareAndSet/remove and
 * src/auth/store.ts revokeConnection. These intentionally do not mention
 * M2.1 diagnostic columns: this fixture reproduces a real old binary's writes.
 * Keep it pinned so CI can test rollback without Git history or network access.
 */
export const M2_BASELINE_SHA = '36325f4a5a1ffee190035add37f6f11e3774746a';

export const M2_SAVE_SQL = `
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
          workspace_id = EXCLUDED.workspace_id, updated_at = EXCLUDED.updated_at, validated_at = EXCLUDED.validated_at, last_used_at = EXCLUDED.last_used_at
        WHERE relay_credentials.credential_version = $14
        RETURNING owner_id`;

export const M2_REMOVE_SQL = `
        INSERT INTO relay_credentials (owner_id, credential_version, status)
        VALUES ($1, $2, 'missing')
        ON CONFLICT (owner_id) DO UPDATE SET
          credential_version = EXCLUDED.credential_version, status = 'missing',
          encryption_key_id = NULL, ciphertext = NULL, iv = NULL, auth_tag = NULL,
          display_suffix = NULL, workspace_id = NULL, validated_at = NULL, last_used_at = NULL, updated_at = now()`;

export const M2_REVOKE_CREDENTIAL_SQL = `UPDATE relay_credentials SET credential_version=$2,status='missing',encryption_key_id=NULL,ciphertext=NULL,
        iv=NULL,auth_tag=NULL,display_suffix=NULL,workspace_id=NULL,validated_at=NULL,last_used_at=NULL,updated_at=now() WHERE owner_id=$1`;
