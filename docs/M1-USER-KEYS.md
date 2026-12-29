# M1: required user keys, OAuth connection, and text collaboration

> Historical M1 design. The active implementation replaces user accounts and
> passwords with connection-only OAuth. See [M2 connection relay](M2-CONNECTION-RELAY.md)
> and the current [README](../README.md). Do not follow M1 sign-up or secret setup
> instructions for a new M2 deployment. Existing legacy tables are left untouched.


Updated December 28, 2026.

## Scope and current status

This phase implements the requested account-to-key connection flow and a small
Claude text interface that exercises it. Each account supplies a Claude API key
once through the service's own HTTPS page, then reuses it for later requests.

The complete local regression run passed **168/168 automated tests with no
skips**, plus **9/9 real Chromium user-flow checks**. Strict TypeScript checking
and the build passed. See [recorded evidence](evidence/m1-tests-2026-12-28.json). **The hosted
account database and secrets are not provisioned, and native ChatGPT OAuth and
real Anthropic inference have not yet been verified.** The existing public M0
file-transfer probe remains deployed and separately tested. No simulated provider
response is counted as a live Claude call.

### Implemented

- Better Auth email/password accounts and durable browser sessions.
- OAuth authorization-code/PKCE flow with dynamic client registration, discovery,
  consent, and refresh support.
- A required post-login key setup page, with enforcement again at consent and
  initial token issuance.
- Per-account encrypted keys in PostgreSQL, validated replacement, deletion,
  workspace selection, and masked account status.
- User identity and scope checks on every protected MCP request.
- Per-user Anthropic client construction and safe provider error handling.
- Model listing and text discussion with explicit caller-supplied history.
- Automated tests with synthetic credentials, actual OAuth library behavior,
  a real PostgreSQL database, and an injected provider HTTP transport.

### Later milestones

Durable topic/session history, stored artifacts, Claude file/image review,
illustrated findings, CAD workers, STL/STEP generation, request-id deduplication,
and calculated dollar costs are not implemented here. They remain in the
[roadmap](IMPLEMENTATION.md). The existing M0 byte-transfer tests do not imply
that a file is already routed into Claude.

## Endpoints and connection behavior

| Path | Purpose | Access |
| --- | --- | --- |
| `/mcp` | Existing M0 file probe | Public when explicitly enabled, or configured bearer token |
| `/claude/mcp` | Claude collaboration tools | Service OAuth token with `claude:interact` |
| `/sign-in` | Create/sign in to a Claude MCP account | Public page; auth library processes credentials |
| `/account/claude-key` | Add/replace/delete the signed-in account's provider key | Browser session |
| `/api/account` | Masked account/key status | Browser session |
| `/api/account/claude-key` | Credential mutations | Browser session, same Origin, JSON |
| `/consent` | Approve a verified OAuth request | Browser session, signed authorization transaction, saved key |
| `/api/auth/*` | Better Auth's sign-in and OAuth endpoints | Library-controlled access |
| `/.well-known/oauth-protected-resource/claude/mcp` | MCP resource metadata | Public |
| `/.well-known/oauth-authorization-server/api/auth` | OAuth authorization server metadata | Public |
| `/healthz` | Application/configuration status | Public; not a provider connectivity test |

The configured issuer is `ORIGIN/api/auth`, and the protected resource is
`ORIGIN/claude/mcp`. The canonical origin comes from `BETTER_AUTH_URL`.
It is not inferred from arbitrary request Host headers.

`PROBE_PUBLIC_MODE=true` affects `/mcp` only. It does not weaken the new Claude
endpoint. When no account infrastructure is configured, `/claude/mcp` returns
HTTP 503 with `CLAUDE_SETUP_REQUIRED`, and account pages explain the missing
operator setup. Incomplete or invalid account configuration keeps those new
paths unavailable and reports `claude_configuration_error` in health output; it
does not take down the independent probe or substitute in-memory storage or an
operator API key.

## Account experience

ChatGPT opens the service's OAuth sign-in flow. A new user creates a Claude MCP
account with an email and password. The account's internal ID, not the email
string, becomes the owner of the stored credential.

The user supplies an Anthropic Developer API key on the next page. Organization-
scoped keys also need an Anthropic workspace ID. The backend calls the Models
API with that candidate and workspace, then saves the encrypted key if validation
succeeds. The user approves the connection, and ChatGPT receives a separate
OAuth token for this service.

Returning accounts reuse saved credentials. The account page shows masked
status and supports replacement and deletion. A failed replacement preserves the
previous key. Deletion clears all active secret columns and immediately prevents
new inference calls. Requests already sent to Anthropic may still finish.

There is no plaintext key read-back endpoint. Keys are never part of tool
arguments, OAuth parameters, transcript storage, browser local storage, or
application logs. The key form uses a password input and clears it after submission.

**Current account limitation:** email verification and password-reset email
sending are not configured. Email is a login identifier, not a verified external
identity. Automatic account linking is disabled. This should be resolved before
presenting the service as a general public account product with email recovery.

## Configuration

| Variable | Required for M1 | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string; remote connections use certificate-verified TLS |
| `BETTER_AUTH_URL` | Yes | Canonical HTTPS origin without `/api/auth` or `/claude/mcp`; HTTP loopback is accepted for local development |
| `BETTER_AUTH_SECRET` | Yes | Auth library secret, at least 32 characters; generate randomly and preserve across restarts |
| `CREDENTIAL_ENCRYPTION_KEYS` | Yes | JSON map of key-version IDs to canonical base64 encodings of independently generated 32-byte encryption keys |
| `CREDENTIAL_ENCRYPTION_KEY_ID` | Yes | Active version in the encryption-key map |
| `TEST_DATABASE_URL` | Tests | Disposable PostgreSQL database for auth and persistence suites |
| `PROBE_PUBLIC_MODE` | Probe only | Explicit persistent anonymous file-probe access |
| `PROBE_PUBLIC_ORIGIN` | Probe only | Deployed origin used by fixture/file-transfer checks |
| `PROBE_BEARER_TOKEN` | Optional probe mode | Token for private SDK/local file-probe testing |

These are **infrastructure settings**. There is no per-user environment variable
and no shared `ANTHROPIC_API_KEY` fallback. Users' provider keys are collected
through the account page and stored as encrypted, owner-bound records.

Keep the database credential, auth secret, and encryption keys out of source
control. On Vercel, store secret settings as protected server environment
variables. Give previews their own database, secrets, and canonical origin when
enabling account functionality there. Do not reuse a production account database
as an unreviewed preview's backing store.

## Local setup

Use Node.js 24 and a local PostgreSQL instance. The commands below assume the
repository root and an empty development database that you control.

```bash
npm ci
cp .env.example .env
```

Set `DATABASE_URL` and `BETTER_AUTH_URL` in the gitignored `.env`. For example,
`BETTER_AUTH_URL=http://127.0.0.1:3000`. Set the probe configuration separately
if you also want to exercise the M0 tools.

Generate the auth and encryption secrets locally. This example writes them to
`.env` without printing their values. Use it for a **new development setup**;
existing encrypted data requires its existing encryption-key versions.

```bash
node --input-type=module <<'NODE'
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';

const values = {
  BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'),
  CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({
    v1: randomBytes(32).toString('base64'),
  }),
  CREDENTIAL_ENCRYPTION_KEY_ID: 'v1',
};
let text = readFileSync('.env', 'utf8');
for (const [name, value] of Object.entries(values)) {
  text = text.split('\n').filter(line => !line.startsWith(`${name}=`)).join('\n');
  text += `\n${name}='${value}'\n`;
}
writeFileSync('.env', text, { mode: 0o600 });
chmodSync('.env', 0o600);
NODE
```

Create the auth and credential schema, then start the app with the local file
loaded explicitly:

```bash
npm run db:migrate
npm run dev
```

Both commands load `.env` when it exists; deployment environment variables can
provide the same settings. The build's conditional migration runs only when
account configuration is present in the build environment. A
probe-only build works without account infrastructure; incomplete configuration
or a migration failure must not be mistaken for a configured Claude service.

Open `http://127.0.0.1:3000/account/claude-key`. The sign-in page appears if you
have no browser session. A local page is suitable for development; ChatGPT needs
a reachable HTTPS deployment or an explicitly configured supported tunnel.

## Production setup

1. Connect a managed PostgreSQL database to the Vercel project. Neon through the
   Vercel Marketplace is the intended provisioning path; another standard
   PostgreSQL service can use the same application interface.
2. Add the five required M1 environment variables. Set `BETTER_AUTH_URL` to the
   public production origin. Keep user provider keys out of these settings.
3. Run the migrations and deploy. Confirm that `/healthz` reports account
   configuration, discovery endpoints respond, and `/claude/mcp` challenges an
   unauthenticated request with OAuth resource metadata.
4. Open the deployed account page and verify sign-up/sign-in against the durable
   database. Do not count a health response alone as evidence of database access.
5. Complete the native ChatGPT checks below with a real key entered on that page.

**Current deployment blocker:** this implementation session did not have a tool
that could create/connect the required hosted PostgreSQL database. Completing
provisioning requires suitable Neon/Vercel access, such as a database plugin or
an authenticated Vercel setup flow. No temporary in-memory production credential
store or placeholder API key has been substituted.

The existing public probe can keep its present configuration. Its endpoint has
no test-window renewal or scheduled shutoff.

## Claude MCP tool contract

### `get_connection_status`

No input fields. Returns the authenticated account's masked credential status
and account-settings URL. It does not decrypt a key for display or call Anthropic.

### `list_claude_models`

No input fields. Uses the saved key to list model IDs and provider-reported
metadata. It follows provider pagination and does not generate a model answer.
Model metadata is not a billing/credit check.

### `ask_claude`

```ts
type AskClaudeInput = {
  model: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  system?: string;
  max_output_tokens?: number;
};
```

The model is explicitly selected. Use `list_claude_models` when a model ID is not
known to be available. Messages may contain prior visible turns for a continuing
discussion. The current implementation has no `session_id`, `owner_id`,
`api_key`, attachment argument, or implicit transcript lookup.

If `max_output_tokens` is omitted, the provider adapter retrieves the selected
model's published `max_tokens` and uses that value. If the provider does not
publish a maximum, the caller must provide an allowance. This is not a configured
application cap or an automatic budget. The provider may still reject values
outside its own supported limits.

The response contains `id`, `model`, `text`, `stop_reason`, and token usage:
`inputTokens`, `outputTokens`, `cacheCreationInputTokens`, and
`cacheReadInputTokens`. Non-visible thinking/signature blocks are excluded.
If `stop_reason` is `max_tokens`, the response was truncated by the requested
allowance and should be described accordingly.

Claude generation is a billed, non-idempotent operation. This phase does not
store request IDs or results for paid-call deduplication. The official SDK's
normal transient-request retry behavior remains enabled. A client timeout is
not proof that no provider work occurred; do not report a missing result as a
successful or free request.

## Storage and lifecycle

`migrateDatabase` runs Better Auth's own schema migration first, then creates
`claude_credentials`. The credential row references the internal auth user.
The database persists sessions, OAuth state, and key records across processes.

The key is encrypted with standard AES-256-GCM using Node/OpenSSL. A separate
versioned encryption-key map lives outside PostgreSQL. Owner, revision, selected
workspace, and encryption-key ID are authenticated with the ciphertext. The
backend must possess the relevant encryption key to use a saved credential.

Replacement validates first and then compares the saved revision before writing.
Deletion clears the active secret and leaves only a non-secret revision marker.
This prevents stale validation from undoing a deletion. A delayed provider 401
also cannot invalidate a newer key. Deleting a key does not erase a discussion
because this phase does not persist discussions.

To rotate infrastructure encryption keys, add a new version and make it active
for future writes. Retain old versions until their rows have been re-encrypted
through a controlled migration or replaced by the user. There is no bulk
reencryption command yet. Backup restoration must include the needed encryption
key versions. Active deletion does not promise immediate deletion from provider-
managed backups or point-in-time recovery history.

## Security and operational limits

- MCP ownership is derived from verified tokens, never a tool-selected ID.
- Same-origin browser checks protect key mutations; credentials are not accepted
  through OAuth query parameters or tool inputs.
- The provider transport fixes the Anthropic origin, refuses redirects, and
  supplies the owner's key/workspace explicitly. SDK environment variables cannot
  silently switch to another account's credential.
- Provider errors return static safe categories rather than raw exceptions,
  response bodies, headers, or exception causes. Invalid downstream credentials
  are not presented as invalid MCP OAuth tokens.
- The credential client disables SDK logging and tracing. Application logging
  must continue to exclude credential submissions and authorization headers.
- A JWT access token can remain usable until expiry after refresh-token
  revocation. Live user/client/session checks apply where the grant permits, but
  are not a universal instant-revocation guarantee. Browser sign-out and ChatGPT
  disconnect are not treated as automatic provider-key deletion events.
- Explicitly deleting the saved provider key blocks new inference immediately,
  even if an OAuth token is still otherwise valid.

Vercel limits a Function request body to **4.5 MB**; `/claude/mcp` matches that
ceiling. The current project has a **300-second** function-duration limit.
Provider request/context/model limits also apply. These are platform constraints,
not newly introduced trial or feature policies. The file probe downloads remote
file references and is governed by its separately documented transport checks.

Large/long-running jobs may need the later asynchronous worker design. This
phase does not claim that every long model response will finish within the
hosting/client timeout. It also does not estimate dollar costs, impose spending
budgets, or delete old keys automatically.

## Tests

Unit tests use synthetic keys and no paid API credentials. Database tests use
actual PostgreSQL with generated per-suite schemas. Set `TEST_DATABASE_URL` to
a disposable database; do not point tests at a user's production account data.

```bash
# Supply TEST_DATABASE_URL in your shell environment first.
npx playwright install chromium
npm run check:all
npm run build
```

`check:all` performs strict type checking, the full database-backed Vitest run,
and the Chromium account/OAuth UI flow. `test:db` and `test:browser` refuse to run
without `TEST_DATABASE_URL`. Chromium is downloaded by the install command; CI
uses `npx playwright install --with-deps chromium`. An environment with an
existing compatible Chromium can set `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

The lighter `npm run check` remains available for a quick typecheck/unit run.
Its database-dependent suites skip when `TEST_DATABASE_URL` is absent. Inspect
the skip count: a passing unit-only run is not a passing OAuth/persistence run.
CI provisions PostgreSQL and sets the variable so those cases execute.

Focused credential/provider checks:

```bash
npm test -- tests/credentials.test.ts tests/credentials-postgres.test.ts tests/provider.test.ts
```

Auth and browser checks:

```bash
npm test -- tests/auth.test.ts
npm run test:browser
```

The browser script drives real sign-up, required key setup, rejected and accepted
synthetic keys, consent, PKCE code exchange, masked status, replacement/deletion,
and sign-out/sign-in. It also checks mobile overflow, JavaScript errors, and
whether keys appear in request URLs. Screenshots are local test artifacts, not
user data or production-connection evidence.

The test transport runs the official Anthropic SDK against controlled HTTP/SSE
responses. It verifies outgoing authorization/workspace headers, model requests,
visible streamed output, safe errors, and usage parsing. It is deliberately
not evidence of Anthropic accepting a real key or charging the correct account.

## Acceptance and evidence

The table distinguishes executed local component/HTTP/browser checks from
hosted and native checks. Full local results are recorded in
[evidence/m1-tests-2026-12-28.json](evidence/m1-tests-2026-12-28.json).

| Requirement | Evidence level and current status |
| --- | --- |
| Required key before new OAuth connection completes | **Pass, auth component:** key checkpoints, direct consent/continuation attempts, initial token issuance |
| PKCE and OAuth resource protection | **Pass, auth component:** actual library flow and invalid-token/scope/audience cases |
| Public discovery and signed continuation | **Pass, auth component:** resource metadata and modified signed-query rejection |
| Credentials survive restart | **Pass, real PostgreSQL:** new pool and vault decrypt the same owner's stored key |
| Encrypted values and owner/workspace/revision binding | **Pass, credential component:** plaintext absent from records; altered metadata rejected |
| Concurrent A/B credential isolation | **Pass, provider component:** parallel SDK requests use each owner's key and workspace |
| No shared environment-key fallback | **Pass, credential/provider component:** missing owner credential sends no provider request even with an ambient key |
| Failed replacement preserves the old key | **Pass, component and SDK metadata path** |
| Replace/delete race correctness | **Pass, component and real PostgreSQL:** stale validation cannot undo a deletion or overwrite a replacement |
| Stale provider 401 cannot invalidate a new key | **Pass, component and real PostgreSQL** |
| Delete removes active encrypted secret | **Pass, real PostgreSQL:** all secret columns cleared; later calls blocked |
| Provider/workspace/billing/rate errors stay distinct | **Pass, provider component:** sanitized static error codes/messages |
| Key validation does not generate a billed answer | **Pass, provider component:** only the Models API is requested |
| Text history, model selection, provider maximum, usage and visible output | **Pass, provider component:** official SDK with controlled streaming responses |
| Browser signup → required key form → consent → PKCE code exchange | **Pass, local Chromium with real PostgreSQL:** nine user-flow checks, including rejected/accepted synthetic keys |
| Browser replacement/deletion, reconnect to account, mobile layout and key exposure checks | **Pass, local Chromium:** zero JavaScript errors, no key-bearing URLs; synthetic provider only |
| Complete account API / protected MCP flow over HTTP | **Pass, 15 HTTP integration cases:** anonymous-first OAuth, real MCP calls, parallel owners, replacement/deletion, refresh/repair, restart, safe errors and configuration fallback |
| Session, Origin, JSON and forged-input checks on actual HTTP routes | **Pass, HTTP integration:** missing/foreign sessions, wrong Origin, non-JSON bodies and owner/key selectors rejected; security headers and masked output checked |
| Hosted database migration, discovery and account flow | **Pending hosted database provisioning/deployment** |
| Native ChatGPT OAuth connect and reconnect | **Not run** |
| Native refresh/disconnect semantics | **Not run** |
| Real saved key accepted by Anthropic and reused for inference | **Not run; requires the user to enter a key on the deployed HTTPS page** |
| Previously deployed M0 file transfer | **Pass, separate historical evidence:** ten executed native checks in [COMPATIBILITY.md](COMPATIBILITY.md) |

Final local regression results:

| Suite | Passed |
| --- | ---: |
| Account/MCP HTTP integration | 15 |
| OAuth/authentication | 29 |
| Credential lifecycle/encryption | 25 |
| Real PostgreSQL credential persistence | 7 |
| Anthropic provider adapter | 25 |
| Existing file download checks | 45 |
| Existing file-probe checks | 15 |
| Deployment/TLS configuration | 7 |
| **Vitest total** | **168, with 0 failures and 0 skips** |
| Separate Chromium user-flow checks | **9/9** |

Strict TypeScript checking and the build also passed. Browser checks reported
zero JavaScript errors. The new suites retain the existing M0 regressions and
exercise real PostgreSQL, real OAuth code/token handling, real MCP HTTP calls,
and real Chromium pages. Anthropic responses are injected fixtures throughout:
**zero live Anthropic calls and zero Claude credits used**.

GitHub CI also passed on implementation commit `a3b8591`: PostgreSQL 18, the
complete test suite, standard Playwright Chromium installation, browser tests,
and the build. [View the successful run](https://github.com/nick-cummings/claude-mcp/actions/runs/52425388229).

Hosted database deployment, native ChatGPT OAuth, and real-provider inference
remain separate pending checks. A local pass does not mark them done.

The local browser run used a real Chromium binary from `@sparticuz/chromium`,
launched by Playwright through `PLAYWRIGHT_CHROMIUM_EXECUTABLE`. The standard
Playwright browser download encountered a CDN HTTP 403 in this execution
environment, which also lacked a system Chromium. The alternative binary let
the actual UI checks run; it is not a claim that the ordinary Playwright download
succeeded here. CI's standard browser-install path subsequently passed in the linked run.

## Native ChatGPT verification after deployment

1. Add a custom connection for `https://YOUR-DEPLOYMENT/claude/mcp` using OAuth.
   Keep the existing `/mcp` probe connection if it is still useful.
2. Create/sign in to a Claude MCP account. Confirm the authorization cannot finish
   before saving an accepted key.
3. Enter a real Developer API key only on the service's HTTPS account page. Add
   workspace context if the provider requires it. Complete consent.
4. Refresh tool discovery/start a new chat as needed. Call
   `get_connection_status`, then `list_claude_models`.
5. Explicitly request a tiny generation using an available model and a small
   caller-chosen output allowance. Record the model, visible answer, usage, and
   provider result. This is a billed inference test, unlike key validation.
6. Send a follow-up with the prior visible turns. Confirm it uses the supplied
   history. Do not claim server-side history persistence.
7. Reconnect the same account and confirm the key does not need to be re-entered.
   Exercise refresh separately; local SDK success does not prove native refresh.
8. Replace the saved key and confirm later requests use the replacement. An
   invalid candidate should leave the working key intact.
9. Delete the saved key. Confirm `get_connection_status` reports missing and a
   new inference request returns a repair instruction without calling Anthropic.
10. Record disconnect/reconnect observations without assuming that disconnect
    deleted a key or instantly revoked every outstanding access token.

Record dates, deployment commit, whether the client was native ChatGPT or a
protocol test client, observed results, and any actual token usage. Never include
secret values, cookies, authorization codes, access/refresh tokens, or signed
credential-bearing URLs in a committed test report.

## References

- [OpenAI authenticated plugin connections](https://developers.openai.com/plugins/build/auth)
- [Better Auth OAuth Provider](https://better-auth.com/docs/plugins/oauth-provider)
- [Better Auth sign-in flow](https://better-auth.com/docs/plugins/oauth-provider/sign-in-flow)
- [Anthropic Developer API keys](https://platform.claude.com/docs/en/manage-claude/api-keys)
- [Anthropic Models API](https://platform.claude.com/docs/en/api/models/retrieve)
- [Anthropic Messages API](https://platform.claude.com/docs/en/api/messages/create)
- [Vercel Function limits](https://vercel.com/docs/functions/limitations)
