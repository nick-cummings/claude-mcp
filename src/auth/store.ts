import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

export const PENDING_TTL_SECONDS = 10 * 60;
export const CODE_TTL_SECONDS = 5 * 60;
export const ACCESS_TTL_SECONDS = 60 * 60;
export const MANAGEMENT_TTL_SECONDS = 24 * 60 * 60;

/** Additive migration: legacy account/password tables are left untouched. */
export const RELAY_AUTH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS relay_oauth_clients (
  client_id TEXT PRIMARY KEY, metadata JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS relay_connections (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES relay_oauth_clients(client_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), revoked_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS relay_oauth_pending (
  id TEXT PRIMARY KEY, browser_token_hash TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES relay_oauth_clients(client_id), redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL, scopes TEXT[] NOT NULL, code_challenge TEXT NOT NULL, state TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS relay_oauth_codes (
  code_hash TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES relay_connections(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES relay_oauth_clients(client_id), redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL, scopes TEXT[] NOT NULL, code_challenge TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS relay_oauth_grants (
  id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES relay_connections(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES relay_oauth_clients(client_id), resource TEXT NOT NULL, scopes TEXT[] NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), revoked_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS relay_oauth_tokens (
  token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES relay_oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')), scopes TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ, consumed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (kind = 'refresh' OR expires_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS relay_oauth_tokens_grant_idx ON relay_oauth_tokens(grant_id);
CREATE TABLE IF NOT EXISTS relay_management_sessions (
  token_hash TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES relay_connections(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS relay_management_connection_idx ON relay_management_sessions(connection_id);
`;

export type GrantStatus = {
  grantCreatedAt: string;
  lastRefreshedAt: string | null;
  accessExpiresAt: string;
  managementExpiresAt: string | null;
};

export type Enrollment = {
  requestId: string; clientId: string; clientName: string; redirectUri: string;
  resource: string; scopes: string[]; csrfToken: string; expiresAt: Date;
};
export type ManagementSession = { connectionId: string; csrfToken: string; expiresAt: Date };
type PendingRow = QueryResultRow & {
  id: string; client_id: string; browser_token_hash: string; redirect_uri: string;
  resource: string; scopes: string[]; code_challenge: string; state: string | null;
  expires_at: Date; metadata?: OAuthClientInformationFull;
};
type GrantRow = QueryResultRow & {
  grant_id: string; connection_id: string; client_id: string; resource: string;
  scopes: string[]; expires_at: Date | null; consumed_at: Date | null;
};
const opaque = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const isOpaque = (value: string) => /^[A-Za-z0-9_-]{43}$/.test(value);
const csrf = (kind: string, token: string, id = '') => createHash('sha256').update(`claude-mcp:${kind}:${id}:${token}`).digest('base64url');
const invalidGrant = () => new InvalidGrantError('The connection authorization is invalid, expired, or already used.');

export class RelayAuthStore {
  constructor(readonly database: Pool, readonly resource: string, readonly issuer: string, readonly allowedScopes: readonly string[]) {}

  async transaction<T>(operation: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.database.connect();
    try {
      await tx.query('BEGIN');
      const result = await operation(tx);
      await tx.query('COMMIT');
      return result;
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally { tx.release(); }
  }

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const result = await this.database.query<{ metadata: OAuthClientInformationFull }>('SELECT metadata FROM relay_oauth_clients WHERE client_id=$1', [clientId]);
    return result.rows[0]?.metadata;
  }

  async registerClient(input: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): Promise<OAuthClientInformationFull> {
    if (input.token_endpoint_auth_method !== 'none') throw new InvalidClientMetadataError('Use the public client authentication method none with PKCE.');
    if (!input.redirect_uris.length || input.redirect_uris.some(uri => {
      try {
        const u = new URL(uri);
        return Boolean(u.username || u.password || u.hash || (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))));
      } catch { return true; }
    })) throw new InvalidClientMetadataError('Redirect URIs must use HTTPS (HTTP loopback is allowed for local clients), without credentials or fragments.');
    if (input.grant_types?.some(type => !['authorization_code', 'refresh_token'].includes(type)) || input.response_types?.some(type => type !== 'code')) {
      throw new InvalidClientMetadataError('Only authorization code and refresh token grants are supported.');
    }
    const client: OAuthClientInformationFull = {
      client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: [...new Set(input.redirect_uris)], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      scope: this.allowedScopes.join(' '), ...(input.client_name ? { client_name: input.client_name } : {}),
    };
    await this.database.query('INSERT INTO relay_oauth_clients (client_id,metadata) VALUES ($1,$2)', [client.client_id, JSON.stringify(client)]);
    return client;
  }

  async startEnrollment(client: OAuthClientInformationFull, params: AuthorizationParams) {
    const resource = params.resource?.href ?? this.resource;
    if (resource !== this.resource) throw new InvalidTargetError('This authorization server only grants access to its Claude MCP endpoint.');
    const scopes = [...new Set(params.scopes?.length ? params.scopes : [this.allowedScopes[0]!])];
    if (scopes.some(scope => !this.allowedScopes.includes(scope))) throw new InvalidScopeError('The requested scope is not supported.');
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError('A valid S256 PKCE challenge is required.');
    const requestId = randomUUID(), browserToken = opaque();
    await this.database.query(`INSERT INTO relay_oauth_pending
      (id,browser_token_hash,client_id,redirect_uri,resource,scopes,code_challenge,state,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()+$9*interval '1 second')`,
    [requestId, digest(browserToken), client.client_id, params.redirectUri, resource, scopes, params.codeChallenge, params.state ?? null, PENDING_TTL_SECONDS]);
    return { requestId, browserToken };
  }

  async getEnrollment(requestId: string, browserToken: string): Promise<Enrollment | null> {
    if (!isOpaque(browserToken)) return null;
    const result = await this.database.query<PendingRow>(`SELECT p.*,c.metadata FROM relay_oauth_pending p
      JOIN relay_oauth_clients c ON c.client_id=p.client_id
      WHERE p.id=$1 AND p.browser_token_hash=$2 AND p.expires_at>now()`, [requestId, digest(browserToken)]);
    const p = result.rows[0];
    return p ? { requestId: p.id, clientId: p.client_id, clientName: p.metadata?.client_name ?? 'MCP client',
      redirectUri: p.redirect_uri, resource: p.resource, scopes: p.scopes,
      csrfToken: csrf('enrollment', browserToken, requestId), expiresAt: p.expires_at } : null;
  }

  async completeEnrollment(requestId: string, browserToken: string, save: (connectionId: string, tx: PoolClient) => Promise<void>) {
    if (!isOpaque(browserToken)) throw invalidGrant();
    return this.transaction(async tx => {
      const pending = await tx.query<PendingRow>(`SELECT * FROM relay_oauth_pending
        WHERE id=$1 AND browser_token_hash=$2 AND expires_at>now() FOR UPDATE`, [requestId, digest(browserToken)]);
      const p = pending.rows[0];
      if (!p) throw invalidGrant();
      const connectionId = randomUUID();
      await tx.query('INSERT INTO relay_connections (id,client_id) VALUES ($1,$2)', [connectionId, p.client_id]);
      // A transaction-backed vault makes failed validation roll back the
      // connection, encrypted key and protocol state together.
      await save(connectionId, tx);
      const key = await tx.query("SELECT 1 FROM relay_credentials WHERE owner_id=$1 AND status='ready'", [connectionId]);
      if (!key.rowCount) throw new InvalidGrantError('An accepted Anthropic API key is required to create a connection.');
      const code = opaque(), managementToken = opaque();
      await tx.query(`INSERT INTO relay_oauth_codes (code_hash,connection_id,client_id,redirect_uri,resource,scopes,code_challenge,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,now()+$8*interval '1 second')`,
      [digest(code), connectionId, p.client_id, p.redirect_uri, p.resource, p.scopes, p.code_challenge, CODE_TTL_SECONDS]);
      await tx.query(`INSERT INTO relay_management_sessions (token_hash,connection_id,expires_at)
        VALUES ($1,$2,now()+$3*interval '1 second')`, [digest(managementToken), connectionId, MANAGEMENT_TTL_SECONDS]);
      await tx.query('DELETE FROM relay_oauth_pending WHERE id=$1', [requestId]);
      const callback = new URL(p.redirect_uri);
      callback.searchParams.set('code', code);
      callback.searchParams.set('iss', this.issuer);
      if (p.state !== null) callback.searchParams.set('state', p.state);
      return { connectionId, managementToken, redirectUrl: callback.href };
    });
  }

  async cancelEnrollment(requestId: string, browserToken: string): Promise<string> {
    if (!isOpaque(browserToken)) throw invalidGrant();
    const result = await this.database.query<PendingRow>(`DELETE FROM relay_oauth_pending
      WHERE id=$1 AND browser_token_hash=$2 AND expires_at>now() RETURNING *`, [requestId, digest(browserToken)]);
    const p = result.rows[0];
    if (!p) throw invalidGrant();
    const callback = new URL(p.redirect_uri);
    callback.searchParams.set('error', 'access_denied');
    callback.searchParams.set('iss', this.issuer);
    if (p.state !== null) callback.searchParams.set('state', p.state);
    return callback.href;
  }

  async getManagementSession(token: string): Promise<ManagementSession | null> {
    if (!isOpaque(token)) return null;
    const result = await this.database.query<{ connection_id: string; expires_at: Date }>(`SELECT s.connection_id,s.expires_at
      FROM relay_management_sessions s JOIN relay_connections c ON c.id=s.connection_id
      WHERE s.token_hash=$1 AND s.expires_at>now() AND c.revoked_at IS NULL`, [digest(token)]);
    const session = result.rows[0];
    return session ? { connectionId: session.connection_id, expiresAt: session.expires_at, csrfToken: csrf('management', token) } : null;
  }

  async challengeForAuthorizationCode(clientId: string, code: string): Promise<string> {
    if (!isOpaque(code)) throw invalidGrant();
    const result = await this.database.query<{ code_challenge: string }>(`SELECT a.code_challenge FROM relay_oauth_codes a
      JOIN relay_connections c ON c.id=a.connection_id
      WHERE a.code_hash=$1 AND a.client_id=$2 AND a.expires_at>now() AND c.revoked_at IS NULL`, [digest(code), clientId]);
    if (!result.rows[0]) throw invalidGrant();
    return result.rows[0].code_challenge;
  }

  async exchangeAuthorizationCode(clientId: string, code: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    if (!isOpaque(code)) throw invalidGrant();
    if (resource && resource.href !== this.resource) throw invalidGrant();
    return this.transaction(async tx => {
      const parent = await tx.query<{ connection_id: string }>('SELECT connection_id FROM relay_oauth_codes WHERE code_hash=$1 AND client_id=$2', [digest(code), clientId]);
      if (!parent.rows[0]) throw invalidGrant();
      // All connection mutations lock the parent first, including explicit
      // deletion and key replacement, to avoid grant/key race windows.
      const active = await tx.query('SELECT id FROM relay_connections WHERE id=$1 AND revoked_at IS NULL FOR UPDATE', [parent.rows[0].connection_id]);
      if (!active.rowCount) throw invalidGrant();
      const result = await tx.query<QueryResultRow & { connection_id: string; redirect_uri: string; resource: string; scopes: string[] }>(`SELECT * FROM relay_oauth_codes
        WHERE code_hash=$1 AND client_id=$2 AND expires_at>now() FOR UPDATE`, [digest(code), clientId]);
      const row = result.rows[0];
      if (!row || redirectUri !== row.redirect_uri || (resource?.href ?? this.resource) !== row.resource) throw invalidGrant();
      const key = await tx.query("SELECT 1 FROM relay_credentials WHERE owner_id=$1 AND status='ready'", [row.connection_id]);
      if (!key.rowCount) throw new InvalidGrantError('The connection no longer has an accepted Anthropic API key. Reconnect to supply one.');
      const grantId = randomUUID();
      await tx.query('INSERT INTO relay_oauth_grants (id,connection_id,client_id,resource,scopes) VALUES ($1,$2,$3,$4,$5)',
        [grantId, row.connection_id, clientId, row.resource, row.scopes]);
      await tx.query('DELETE FROM relay_oauth_codes WHERE code_hash=$1', [digest(code)]);
      return this.issueTokens(tx, grantId, row.scopes);
    });
  }

  private async issueTokens(tx: PoolClient, grantId: string, scopes: string[]): Promise<OAuthTokens> {
    const accessToken = opaque(), refreshToken = opaque();
    await tx.query(`INSERT INTO relay_oauth_tokens (token_hash,grant_id,kind,scopes,expires_at) VALUES
      ($1,$2,'access',$5,now()+$4*interval '1 second'),($3,$2,'refresh',$5,NULL)`, [digest(accessToken), grantId, digest(refreshToken), ACCESS_TTL_SECONDS, scopes]);
    return { token_type: 'Bearer', access_token: accessToken, refresh_token: refreshToken, expires_in: ACCESS_TTL_SECONDS, scope: scopes.join(' ') };
  }

  async exchangeRefreshToken(clientId: string, token: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    if (!isOpaque(token)) throw invalidGrant();
    if (resource && resource.href !== this.resource) throw invalidGrant();
    const result = await this.transaction(async tx => {
      const parent = await tx.query<{ connection_id: string }>(`SELECT g.connection_id FROM relay_oauth_tokens t JOIN relay_oauth_grants g ON g.id=t.grant_id
        WHERE t.token_hash=$1 AND t.kind='refresh' AND g.client_id=$2`, [digest(token), clientId]);
      if (!parent.rows[0]) throw invalidGrant();
      const active = await tx.query('SELECT id FROM relay_connections WHERE id=$1 AND revoked_at IS NULL FOR UPDATE', [parent.rows[0].connection_id]);
      if (!active.rowCount) throw invalidGrant();
      const found = await tx.query<GrantRow>(`SELECT t.grant_id,t.expires_at,t.consumed_at,g.connection_id,g.client_id,g.resource,t.scopes
        FROM relay_oauth_tokens t JOIN relay_oauth_grants g ON g.id=t.grant_id
        WHERE t.token_hash=$1 AND t.kind='refresh' AND g.client_id=$2 AND g.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at>now()) FOR UPDATE OF t,g`, [digest(token), clientId]);
      const row = found.rows[0];
      if (!row || (resource?.href ?? this.resource) !== row.resource) throw invalidGrant();
      if (row.consumed_at) {
        // Commit replay revocation before reporting invalid_grant.
        await tx.query('UPDATE relay_oauth_grants SET revoked_at=now() WHERE id=$1', [row.grant_id]);
        return null;
      }
      const requested = scopes ?? row.scopes;
      if (requested.some(scope => !row.scopes.includes(scope))) throw new InvalidScopeError('A refresh cannot increase the granted scope.');
      await tx.query('UPDATE relay_oauth_tokens SET consumed_at=now() WHERE token_hash=$1', [digest(token)]);
      return this.issueTokens(tx, row.grant_id, requested);
    });
    if (!result) throw invalidGrant();
    return result;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (!isOpaque(token)) throw new InvalidTokenError('The connection token is invalid.');
    const found = await this.database.query<GrantRow>(`SELECT t.grant_id,t.expires_at,g.connection_id,g.client_id,g.resource,t.scopes
      FROM relay_oauth_tokens t JOIN relay_oauth_grants g ON g.id=t.grant_id JOIN relay_connections c ON c.id=g.connection_id
      WHERE t.token_hash=$1 AND t.kind='access' AND t.expires_at>now() AND t.consumed_at IS NULL
      AND g.revoked_at IS NULL AND c.revoked_at IS NULL`, [digest(token)]);
    const row = found.rows[0];
    if (!row?.expires_at || row.resource !== this.resource) throw new InvalidTokenError('The connection token is invalid or expired.');
    return { token, clientId: row.client_id, scopes: row.scopes, expiresAt: row.expires_at.getTime() / 1000,
      resource: new URL(row.resource), extra: { connectionId: row.connection_id, grantId: row.grant_id } };
  }

  // Read only on a status call, scoped to the grant verified on this request.
  // A refresh is counted only after the rotation transaction has committed.
  async grantStatus(connectionId: string, grantId: string, expiresAt: number): Promise<GrantStatus> {
    const { rows: [row] } = await this.database.query<{
      created_at: Date; refreshed_at: Date | null; management_expires_at: Date | null;
    }>(`SELECT g.created_at,
        (SELECT max(t.consumed_at) FROM relay_oauth_tokens t
          WHERE t.grant_id = g.id AND t.kind = 'refresh') AS refreshed_at,
        (SELECT max(m.expires_at) FROM relay_management_sessions m
          WHERE m.connection_id = g.connection_id) AS management_expires_at
      FROM relay_oauth_grants g JOIN relay_connections c ON c.id = g.connection_id
      WHERE g.id = $1 AND g.connection_id = $2 AND g.revoked_at IS NULL AND c.revoked_at IS NULL`,
    [grantId, connectionId]);
    if (!row) throw invalidGrant();
    return {
      grantCreatedAt: row.created_at.toISOString(),
      lastRefreshedAt: row.refreshed_at?.toISOString() ?? null,
      accessExpiresAt: new Date(expiresAt * 1000).toISOString(),
      managementExpiresAt: row.management_expires_at?.toISOString() ?? null,
    };
  }

  async revokeToken(clientId: string, request: OAuthTokenRevocationRequest): Promise<void> {
    if (!isOpaque(request.token)) return;
    // Revoking an OAuth token revokes its grant; only explicit connection
    // deletion clears the saved provider key. Disconnect callbacks vary by host.
    await this.database.query(`UPDATE relay_oauth_grants SET revoked_at=now()
      WHERE client_id=$1 AND id IN (SELECT grant_id FROM relay_oauth_tokens WHERE token_hash=$2)`, [clientId, digest(request.token)]);
  }

  async revokeConnection(connectionId: string): Promise<void> {
    await this.transaction(async tx => {
      const existing = await tx.query('SELECT id FROM relay_connections WHERE id=$1 FOR UPDATE', [connectionId]);
      if (!existing.rowCount) return;
      await tx.query('UPDATE relay_connections SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1', [connectionId]);
      await tx.query(`UPDATE relay_credentials SET credential_version=$2,status='missing',encryption_key_id=NULL,ciphertext=NULL,
        iv=NULL,auth_tag=NULL,display_suffix=NULL,workspace_id=NULL,validated_at=NULL,last_used_at=NULL,
        last_revalidated_at=NULL,last_provider_error=NULL,last_provider_error_at=NULL,updated_at=now() WHERE owner_id=$1`, [connectionId, randomUUID()]);
      await tx.query('UPDATE relay_oauth_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE connection_id=$1', [connectionId]);
      await tx.query('DELETE FROM relay_oauth_codes WHERE connection_id=$1', [connectionId]);
      await tx.query('DELETE FROM relay_management_sessions WHERE connection_id=$1', [connectionId]);
    });
  }

}
