import express from 'express';
import type { Pool } from 'pg';
import type { OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import { InvalidTokenError, InsufficientScopeError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { RelayAuthStore, PENDING_TTL_SECONDS, type GrantStatus } from './store.js';
export { RELAY_AUTH_SCHEMA_SQL, MANAGEMENT_TTL_SECONDS, PENDING_TTL_SECONDS } from './store.js';

export const CLAUDE_SCOPE = 'claude:interact';
export const AUTH_SCOPES = [CLAUDE_SCOPE, 'offline_access'] as const;
export const ENROLLMENT_COOKIE = 'claude_mcp_enrollment';
export const MANAGEMENT_COOKIE = 'claude_mcp_management';

/** All OAuth identifiers come from one configured origin, never Host headers. */
export function authUrls(origin: string) {
  const url = new URL(origin);
  if (
    url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  ) throw new Error('The auth origin must be HTTPS, or HTTP on loopback for development.');
  return {
    origin: url.origin, issuer: `${url.origin}/api/auth`, resource: `${url.origin}/claude/mcp`,
    resourceMetadata: `${url.origin}/.well-known/oauth-protected-resource/claude/mcp`,
    authorizationMetadata: `${url.origin}/.well-known/oauth-authorization-server/api/auth`,
    authorize: `${url.origin}/api/auth/oauth2/authorize`, token: `${url.origin}/api/auth/oauth2/token`,
    register: `${url.origin}/api/auth/oauth2/register`, revoke: `${url.origin}/api/auth/oauth2/revoke`,
  };
}

export type CreateAuthOptions = {
  database: Pool; origin: string;
  /** Compatibility injection; code exchange checks key status in its transaction. */
  hasUsableKey?: (connectionId: string) => Promise<boolean>;
};

export function createAuth(options: CreateAuthOptions) {
  const urls = authUrls(options.origin);
  const store = new RelayAuthStore(options.database, urls.resource, urls.issuer, AUTH_SCOPES);
  const provider: OAuthServerProvider = {
    clientsStore: store,
    async authorize(client, params, res) {
      const pending = await store.startEnrollment(client, params);
      res.cookie(ENROLLMENT_COOKIE, pending.browserToken, {
        httpOnly: true, secure: urls.origin.startsWith('https:'), sameSite: 'lax', path: '/', maxAge: PENDING_TTL_SECONDS * 1000,
      });
      // Browser navigation always receives an HTTP redirect, regardless of
      // Accept or Fetch Metadata headers. No JSON redirect envelope is used.
      res.redirect(302, `/connect?request=${encodeURIComponent(pending.requestId)}`);
    },
    challengeForAuthorizationCode: (client, code) => store.challengeForAuthorizationCode(client.client_id, code),
    exchangeAuthorizationCode: (client, code, _verifier, redirectUri, resource) => store.exchangeAuthorizationCode(client.client_id, code, redirectUri, resource),
    exchangeRefreshToken: (client, token, scopes, resource) => store.exchangeRefreshToken(client.client_id, token, scopes, resource),
    verifyAccessToken: token => store.verifyAccessToken(token),
    revokeToken: (client, request) => store.revokeToken(client.client_id, request),
  };
  const router = express.Router();
  const metadata = {
    issuer: urls.issuer, authorization_endpoint: urls.authorize, token_endpoint: urls.token,
    registration_endpoint: urls.register, revocation_endpoint: urls.revoke,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'], scopes_supported: [...AUTH_SCOPES],
    // Our completion includes iss; pinned SDK validation-error callbacks do
    // not. Do not claim complete RFC 9207 support in discovery metadata.
    authorization_response_iss_parameter_supported: false,
  };
  router.get(['/.well-known/oauth-authorization-server/api/auth', '/.well-known/oauth-authorization-server'], (_req, res) => res.json(metadata));
  // SDK defaults are process-local IP counters. On a serverless proxy they can
  // lump unrelated clients together and reset unpredictably between instances.
  // Operator-managed edge abuse controls belong outside this connection flow.
  router.use('/api/auth/oauth2/authorize', authorizationHandler({ provider, rateLimit: false }));
  router.use('/api/auth/oauth2/token', tokenHandler({ provider, rateLimit: false }));
  router.use('/api/auth/oauth2/register', clientRegistrationHandler({ clientsStore: store, rateLimit: false }));
  router.use('/api/auth/oauth2/revoke', revocationHandler({ provider, rateLimit: false }));
  return { urls, store, provider, router, metadata };
}

export type Auth = ReturnType<typeof createAuth>;
export type AuthenticatedConnection = { connectionId: string; grantId: string; clientId: string; scopes: string[]; grantStatus: () => Promise<GrantStatus> };

class McpAccessError extends Error {
  readonly headers: Headers;
  constructor(readonly statusCode: 401 | 403, metadata: string) {
    super(statusCode === 403 ? 'The connection does not grant the required scope.' : 'Connect Claude MCP with OAuth to use this endpoint.');
    this.headers = new Headers({ 'WWW-Authenticate': `Bearer resource_metadata="${metadata}", scope="${CLAUDE_SCOPE}"` });
  }
}

export function createMcpAccessVerifier(auth: Auth) {
  return async (request: Request): Promise<AuthenticatedConnection> => {
    try {
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.get('authorization') ?? '');
      if (!match?.[1]) throw new InvalidTokenError('A bearer connection token is required.');
      const info = await auth.provider.verifyAccessToken(match[1]);
      if (info.resource?.href !== auth.urls.resource || typeof info.extra?.connectionId !== 'string') throw new InvalidTokenError('The token is not valid for this connection.');
      if (!info.scopes.includes(CLAUDE_SCOPE)) throw new InsufficientScopeError('The required Claude scope was not granted.');
      const { connectionId, grantId } = info.extra;
      const { expiresAt } = info;
      if (typeof grantId !== 'string' || !expiresAt) throw new InvalidTokenError('Missing grant metadata.');
      return {
        connectionId, grantId, clientId: info.clientId, scopes: info.scopes,
        grantStatus: () => auth.store.grantStatus(connectionId, grantId, expiresAt),
      };
    } catch (error) {
      if (error instanceof InvalidTokenError) throw new McpAccessError(401, auth.urls.resourceMetadata);
      if (error instanceof InsufficientScopeError) throw new McpAccessError(403, auth.urls.resourceMetadata);
      // Infrastructure failures remain 503 at the MCP boundary.
      throw error;
    }
  };
}

export async function getProtectedResourceMetadata(auth: Auth) {
  return { resource: auth.urls.resource, authorization_servers: [auth.urls.issuer],
    scopes_supported: [CLAUDE_SCOPE], bearer_methods_supported: ['header'] };
}
