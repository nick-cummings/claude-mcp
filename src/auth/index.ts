import { betterAuth } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { createAuthClient } from 'better-auth/client';
import { createDpopReplayStore } from 'better-auth/oauth2';
import { jwt } from 'better-auth/plugins';
import {
  createResourceServerChallenge,
  getOAuthProviderApi,
  oauthProvider,
  verifyOAuthQueryParams,
} from '@better-auth/oauth-provider';
import { oauthProviderResourceClient } from '@better-auth/oauth-provider/resource-client';
import type { Pool } from 'pg';
import { z } from 'zod';

export const CLAUDE_SCOPE = 'claude:interact';
export const AUTH_SCOPES = ['openid', 'profile', 'offline_access', CLAUDE_SCOPE] as const;

/** All OAuth identifiers come from one configured origin, never Host headers. */
export function authUrls(origin: string) {
  const url = new URL(origin);
  if (
    url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  ) throw new Error('The auth origin must be HTTPS, or HTTP on loopback for development.');
  return {
    origin: url.origin,
    issuer: `${url.origin}/api/auth`,
    resource: `${url.origin}/claude/mcp`,
    resourceMetadata: `${url.origin}/.well-known/oauth-protected-resource/claude/mcp`,
    authorizationMetadata: `${url.origin}/.well-known/oauth-authorization-server/api/auth`,
  };
}

export type CreateAuthOptions = {
  database: Pool;
  origin: string;
  secret: string;
  /** Checks durable credential status only; never validates by making inference calls. */
  hasUsableKey: (userId: string) => Promise<boolean>;
};

function keyRequired() {
  return new APIError('FORBIDDEN', {
    error: 'access_denied',
    code: 'CLAUDE_API_KEY_REQUIRED',
    error_description: 'Save an Anthropic API key on the account page before connecting Claude.',
  });
}

export function createAuth(options: CreateAuthOptions) {
  const urls = authUrls(options.origin);
  if (options.secret.length < 32) throw new Error('The auth secret must contain at least 32 characters.');
  const requireKey = async (userId: string | undefined) => {
    if (!userId || !(await options.hasUsableKey(userId))) throw keyRequired();
  };

  const provider = oauthProvider({
    loginPage: '/sign-in',
    consentPage: '/consent',
    scopes: [...AUTH_SCOPES],
    grantTypes: ['authorization_code', 'refresh_token'],
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    clientRegistrationDefaultApplicationType: 'infer',
    clientRegistrationDefaultScopes: [...AUTH_SCOPES],
    clientRegistrationDefaultResources: [urls.resource],
    resources: [{ identifier: urls.resource, allowedScopes: [...AUTH_SCOPES] }],
    postLogin: {
      page: '/account/claude-key',
      shouldRedirect: async ({ user }) => !(await options.hasUsableKey(user.id)),
      // Consent can resume a previously cleared step. Recheck the key even if
      // it was removed in another tab before that signed consent is submitted.
      consentReferenceId: async ({ user }) => {
        await requireKey(user?.id);
        return undefined;
      },
    },
    // Close the gap between issuing a code and exchanging it. Existing grants
    // may still refresh so account status and key repair stay available after
    // key deletion; every Claude request separately requires its owner's key.
    // Credentials remain outside token claims, including masked identifiers.
    extensions: [{ claims: { accessToken: async ({ user, grantType }) => {
      if (grantType === 'authorization_code') await requireKey(user?.id);
      return {};
    } } }],
  });

  return betterAuth({
    appName: 'Claude MCP',
    baseURL: urls.origin,
    basePath: '/api/auth',
    secret: options.secret,
    database: options.database,
    trustedOrigins: [urls.origin],
    emailAndPassword: { enabled: true },
    account: { accountLinking: { enabled: false } },
    // Keep the same browser protections in tests and production. Better Auth
    // otherwise relaxes these checks under NODE_ENV=test.
    advanced: { disableCSRFCheck: false, disableOriginCheck: false },
    session: { storeSessionInDatabase: true },
    rateLimit: { storage: 'database' },
    // Browser session JWTs are not OAuth grants. Only /oauth2/token issues
    // access tokens; the verifier below additionally requires at+jwt + azp.
    disabledPaths: ['/token'],
    onAPIError: { errorURL: '/auth/error' },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      provider,
      {
        id: 'claude-mcp-live-grant',
        endpoints: {
          checkClaudeAccessGrant: createAuthEndpoint('/claude-mcp/check-grant', {
            method: 'POST',
            metadata: { SERVER_ONLY: true },
            body: z.object({ token: z.string() }),
          }, async (ctx) => {
            // Use the provider's documented in-process API, which checks
            // client/resource status and the session when the grant has one.
            // The outer resource verifier separately validates DPoP and JWT
            // type/audience/scopes before calling this server-only endpoint.
            const payload = await getOAuthProviderApi(ctx, provider.options)
              .requireActiveAccessToken(ctx.body.token);
            if (!payload.sub || !(await ctx.context.internalAdapter.findUserById(payload.sub))) {
              throw new APIError('UNAUTHORIZED', { error: 'invalid_token', error_description: 'The linked account is no longer available.' });
            }
            return { userId: payload.sub };
          }),
        },
      },
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
export type AuthenticatedUser = { userId: string; clientId: string; scopes: string[] };

export function createMcpAccessVerifier(auth: Auth) {
  const client = createAuthClient({ plugins: [oauthProviderResourceClient(auth)] });
  return async (request: Request): Promise<AuthenticatedUser> => {
    const context = await auth.$context;
    const urls = authUrls(new URL(context.baseURL).origin);
    try {
      const payload = await client.verifyAccessTokenRequest(request, {
        verifyOptions: {
          issuer: urls.issuer,
          audience: urls.resource,
          typ: 'at+jwt',
          requiredClaims: ['azp', 'sub', 'exp'],
        },
        requiredScopes: [CLAUDE_SCOPE],
        dpop: { replayStore: createDpopReplayStore(context) },
      });
      if (typeof payload.sub !== 'string' || typeof payload.azp !== 'string') {
        throw new APIError('UNAUTHORIZED', { error: 'invalid_token', error_description: 'The token does not identify an authorized user and client.' });
      }
      // The library has already parsed and authenticated this header. Extract
      // its token solely to perform the provider's live-grant check in-process.
      const token = request.headers.get('authorization')?.trim().split(/\s+/)[1];
      if (!token) throw new APIError('UNAUTHORIZED', { error: 'invalid_token' });
      const grant = await auth.api.checkClaudeAccessGrant({ body: { token } });
      if (grant.userId !== payload.sub) throw new APIError('UNAUTHORIZED', { error: 'invalid_token' });
      return {
        userId: payload.sub,
        clientId: payload.azp,
        scopes: typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [],
      };
    } catch (error) {
      // Preserve the library challenge on liveness failures as well as on the
      // initial JWT checks, so the MCP client can rediscover/reconnect.
      throw createResourceServerChallenge(error, urls.resource, { request }) ?? error;
    }
  };
}

/** Public discovery for the protected endpoint; no user session is required. */
export async function getProtectedResourceMetadata(auth: Auth) {
  const { baseURL } = await auth.$context;
  const urls = authUrls(new URL(baseURL).origin);
  const client = createAuthClient({ plugins: [oauthProviderResourceClient(auth)] });
  return client.getProtectedResourceMetadata({
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: [CLAUDE_SCOPE],
    bearer_methods_supported: ['header'],
  });
}

/** Extract only the parameters the OAuth library signed, then verify them. */
export async function verifySignedOAuthQuery(auth: Auth, url: string): Promise<URLSearchParams | null> {
  const params = new URL(url).searchParams;
  const signed = new Set(['sig', 'ba_param', ...params.getAll('ba_param')]);
  const query = new URLSearchParams([...params].filter(([name]) => signed.has(name)));
  const { secret } = await auth.$context;
  return await verifyOAuthQueryParams(query.toString(), secret) ? query : null;
}
