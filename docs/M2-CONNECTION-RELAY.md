# M2: accountless connection relay

Status: implementation complete; local and hosted CI gates passed (220 tests, 13 Chromium
checks, strict TypeScript, build). The preview is deployed; actual hosted
verification and remaining native-test limits are recorded in
[M2-VERIFICATION.md](M2-VERIFICATION.md). This plan supersedes M1's
password-based enrollment. M1 documents and evidence remain historical records.

## Goal and boundaries

Claude MCP is a communication relay. A person connects ChatGPT by supplying an
Anthropic API key in a browser form; they do not create an account, choose a
password, provide an email address, or maintain a profile. ChatGPT receives a
separate OAuth credential and never receives the Anthropic key in a tool result.

The existing production M0 file-transfer probe stays intact. The M1 preview
branch and its configured test database are the deployment target for M2. Do not
copy, remove, or decrypt existing user credentials to migrate them. Old account
tables remain inactive pending a separately authorized cleanup.

M2 does not add CAD execution, durable conversations, project storage, or file
hosting. Requests supply the conversation context they need. A dormant-connection
cleanup policy, including the suggested 30 days, is deferred. Connection records
do not acquire an automatic trial period or shutdown date.

## User journey

1. Add the preview's `/claude/mcp` endpoint as a native Streamable HTTP MCP and
   choose Authenticate.
2. Standard OAuth discovery, dynamic public-client registration, and PKCE lead
   to a browser connection page. A top-level GET returns HTML or a real HTTP
   redirect; it must never display a JSON redirect instruction.
3. Review the requesting client and callback destination. Enter the Anthropic
   key and, only if needed, its workspace ID. The form validates with the Models
   API without requesting an inference completion.
4. An explicit connect action creates a connection and grants access. A
   single-use authorization code is exchanged for scoped access/refresh tokens.
   API keys never appear in URLs, OAuth tokens, metadata, chat, or logs.
5. The browser retains a limited connection-management session. It can show
   masked status, replace a key after validation, or delete the connection/key.
   Losing that browser session means reconnecting and supplying the key again;
   there is no account recovery or password reset.

Reauthentication and consent must not silently attach an unrelated client or
browser to an existing connection. Disconnecting a plugin inside ChatGPT is not
assumed to notify the server or erase its key; explicit server deletion is
documented separately.

## Implementation sequence

### 1. Replace account authentication with connection authorization

- Use the pinned MCP SDK's OAuth endpoint handlers and provider interface.
- Preserve issuer `/api/auth`, the `/api/auth/oauth2/*` endpoints, and protected
  resource `/claude/mcp` so the existing preview origin remains usable.
- Support public dynamic client registration, authorization code plus PKCE S256,
  scoped bearer access, refresh rotation, and revocation.
- Persist only hashed bearer/code/session capabilities. Bind codes to client,
  exact redirect URI, resource, scope, and PKCE challenge. Consume them atomically.
- Check current connection/grant status on every protected request. Database
  outages fail closed with sanitized service errors.
- Browser enrollment is short-lived OAuth transaction state, bound to a browser
  cookie and protected against cross-origin submissions. Protocol code/token
  expiration is distinct from connection expiration.

### 2. Make key ownership and persistence connection-specific

- Add `relay_*` tables rather than modifying/deleting legacy Better Auth tables.
- Encrypt keys with the existing AES-256-GCM envelope and versioned key ring.
  Bind authenticated encryption to the connection and credential revision.
- Keep compare-and-swap replacement and deletion tombstones so an in-flight save
  cannot restore a deleted or replaced key.
- Make enrollment completion transactional: no usable OAuth grant without a
  validated encrypted key, and no partially-created connection after failure.
- Delete secret fields and revoke associated grants together on explicit deletion.

### 3. Simplify the browser and MCP interfaces

- Remove sign-up, sign-in, passwords, profiles, and the separate account consent
  workflow. Present one connection form with clear consent and callback details.
- Each new OAuth authorization creates a separate connection. Existing OAuth
  grants reuse their encrypted key through refresh; no browser auto-attachment.
- Show only a masked suffix and safe status. Clear key inputs after submission.
- Preserve `get_connection_status`, `list_claude_models`, and `ask_claude` with
  connection-oriented wording and no key fields in tool schemas.
- Preserve the independent M0 probe routes and tests.

### 4. Revalidate on use, with no background expiry job

- Validate on enrollment/replacement using Models metadata.
- Record successful provider use as evidence that the key remains usable.
- If validation is stale (initial default: 24 hours, operator configurable),
  validate lazily on the next provider operation. This is a validation cadence,
  not a key or connection lifetime.
- A definite provider 401 marks only the matching key revision as needing
  attention. Rate limits, billing problems, permissions, timeouts, and outages
  remain separate actionable errors.
- Record usage timestamps without retaining requests/responses. Do not implement
  automatic deletion or let metadata polling imply a future retention policy.

### 5. Configuration and deployment compatibility

- Prefer a clearly named public-origin setting while accepting the existing
  `BETTER_AUTH_URL` as a compatibility alias for this preview.
- Reuse the configured database and encryption key ring. Do not require a new
  secret merely to remove the account system. The old Better Auth signing secret
  can remain configured but is no longer an account dependency.
- Keep migration behavior explicit and documented. The existing configured
  preview build runs additive migrations; local/CI tests use disposable databases.
- Deploy only the scoped preview branch after local checks and preserve production.

## Verification gates

| Layer | Required evidence |
| --- | --- |
| Static/build | Strict TypeScript, clean build, reproducible lockfile |
| Credentials | Encryption, owner isolation, safe errors, failed replacement preservation, delete/save and delayed-401 races |
| PostgreSQL | Fresh and repeated additive migrations, durable restart, transaction rollback, atomic code consumption/refresh/revocation |
| OAuth HTTP | Metadata, public registration, PKCE, exact client/redirect/resource binding, replay rejection, scopes, refresh, revoked/deleted connection denial |
| Browser | Actual Chromium navigation to HTML, no password/account UI, empty/rejected key cannot connect, synthetic successful connection, masked management, replacement/deletion, no secret URLs or browser errors |
| Provider | Injected synthetic transport only; validation cadence, 401 vs billing/429/outage behavior; no live Anthropic request |
| Regression | Existing probe/download tests and credential/model/request-budget behavior |
| Hosted CI | PostgreSQL 18 plus installed Chromium; all required tests pass |
| Preview | Ready deployment, actual public discovery and unauthenticated challenge; production probe still unchanged |
| Native user test | Separate later evidence: ChatGPT OAuth, tools, metadata, and an explicitly requested live Claude response |

Tests must report actual counts and skips, and distinguish local SDK/browser
results from native ChatGPT. Synthetic test keys and local database passwords are
not production credentials. Do not use the user's dummy account or real API key.

## Native-test readiness and remaining external gate

The existing preview hostname has been reported as Dangerous by Chrome. A code
change or successful metadata check does not clear that warning. Do not bypass it
or submit an Anthropic key there while it remains flagged. The final report must
separate implementation/preview readiness from this browser-reputation blocker
and from the still-unverified native ChatGPT/Anthropic round trip.

The shortest eventual live test is: authenticate the native MCP on a browser-safe
host, enter a key in the browser form, call `get_connection_status`, call
`list_claude_models`, then explicitly request a small `ask_claude` completion.
Model generation and file/CAD review require their own later capability tests.
