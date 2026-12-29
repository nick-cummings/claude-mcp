# Connection flow and per-user Claude API keys

> Historical M1 design. The active implementation replaces user accounts and
> passwords with connection-only OAuth. See [M2 connection relay](M2-CONNECTION-RELAY.md)
> and the current [README](../README.md). Do not follow M1 sign-up or secret setup
> instructions for a new M2 deployment. Existing legacy tables are left untouched.


**Status: implemented M1 application code, December 28, 2026.** The complete
local run passed 168 automated tests with no skips, plus nine real Chromium
account-flow checks. Tests use a real PostgreSQL database and synthetic provider
responses. Strict TypeScript checking and the build also passed. Hosted account infrastructure, a
real-key inference test, and native ChatGPT OAuth verification remain pending.
See [M1 setup and evidence](M1-USER-KEYS.md) for the precise verification status.
The previously verified M0 probe remains available at `/mcp`.

## Decision and implemented scope

Each user supplies their own Anthropic Developer API key when connecting the
Claude integration. The backend encrypts and durably stores it under the
signed-in account, then reuses it for that account's Claude requests. A returning
user does not need to paste the same key for each chat or reconnect.

A new OAuth connection cannot complete without a validated saved credential.
This is the requested connection requirement. There is no application trial
window, key-expiration date, mandatory spending budget, or automatic credential
deletion deadline. Provider-imposed expiration and revocation still apply.

M1 implements text collaboration at `/claude/mcp`. It does not add stored
conversation transcripts, file review, artifact storage, or a CAD worker. The
caller explicitly supplies any prior conversation turns needed for a follow-up.

## Two separate credentials

| Credential | Used by | Purpose |
| --- | --- | --- |
| Service OAuth token | ChatGPT calling Claude MCP | Identify the connected account and authorize Claude tools |
| User's Anthropic Developer API key | Claude MCP calling Anthropic | Bill and authorize downstream requests through that user's provider account/workspace |

The Claude key is not an MCP bearer token, OAuth client secret, or identity
selector. It is never supplied through a chat message or an MCP tool argument.
The model does not receive it in prompts, token claims, or tool results.

## Connection experience

1. ChatGPT begins OAuth against `/claude/mcp`. The public discovery documents
   identify the authorization server at `/api/auth`.
2. The user signs in or creates a Claude MCP account at `/sign-in`.
3. Better Auth's post-login step checks the account's durable key status. If no
   usable saved key exists, it directs the user to `/account/claude-key`.
4. The user enters a Developer API key and an optional workspace ID. The form
   sends the candidate directly to the backend over HTTPS.
5. The backend makes an authenticated Models API request. On success, it encrypts
   the candidate and atomically saves it under the authenticated account.
6. The account page resumes the library-owned authorization transaction. The
   user approves the connection, and ChatGPT exchanges its authorization code
   using PKCE.
7. ChatGPT receives the service's OAuth tokens. Each Claude tool request verifies
   those tokens, obtains the owner from their trusted identity, and loads that
   owner's saved provider credential.

The key requirement is checked at the post-login step, consent, and the
initial authorization-code token exchange. Changing a query parameter or
submitting consent directly does not bypass key setup. Deleting the key while
an authorization is in progress prevents that initial connection from finishing.
Existing grants may still refresh after key deletion so connection status and
the repair link remain usable; inference independently requires a saved key.

### Account identity

Better Auth owns password authentication, browser sessions, authorization codes,
PKCE, OAuth tokens, and signing keys. The stable internal user ID is the
credential owner. Tool arguments, email addresses, caller-provided IDs, and API
keys do not select that owner.

The current account UI uses email and password. **Email verification and
password-recovery email delivery are not configured.** An email address is a
login identifier, not a verified external identity or permission to link another
account. Automatic account linking is disabled. Browser session state and OAuth
state are stored in PostgreSQL rather than a process-local map.

### OAuth and browser boundaries

The implementation uses Better Auth and `@better-auth/oauth-provider`, with
OAuth authorization-code and refresh-token grants, PKCE S256, and dynamic client
registration. Resource metadata is public; protected Claude calls require the
`claude:interact` scope.

The resource verifier checks the configured issuer and audience, token type,
expiry, subject, authorized client, and required scope. It also asks the OAuth
library to check live client/resource state, the associated session when the
grant has one, and whether the user still exists. Browser-session JWT issuance
is disabled; a browser session token cannot substitute for an OAuth access token.
The canonical issuer and resource URL come from configured origin settings,
not an incoming Host header.

OAuth continuation parameters are signed and verified by the library. The
account page does not accept arbitrary return URLs or account selectors.
Credential changes require a signed-in browser session, the same Origin as the
account page, and JSON input. Pages use a nonce-based content security policy,
no-referrer policy, no-store caching, escaped display values, and no third-party
analytics scripts.

## Provider key and workspace handling

Use an Anthropic **Developer API key**, not an Admin API key or a consumer Claude
subscription token. Key validation does not depend on a hardcoded key prefix;
Anthropic determines whether the credential is accepted.

A key may be scoped to one workspace or to an organization. Organization-scoped
keys require an `anthropic-workspace-id` header. The optional workspace field is
saved with the credential, validated in that context, and sent on every provider
request. A workspace-scoped key can omit it.

Validation calls `GET /v1/models` with a one-model page request, not a generation
request. A successful response establishes current authentication/metadata
access. It does not guarantee available credit, access to a particular model,
or success of a later inference request. An empty model list is not misreported
as an invalid key.

Provider errors distinguish invalid/revoked keys, missing or invalid workspace
selection, permissions, billing/spending limits, rate limits, network failures,
and temporary service failures. Only a provider authentication rejection marks
the saved credential as needing attention. A transient failure, model error, or
billing issue does not erase an otherwise valid key.

## Durable encrypted storage

PostgreSQL holds Better Auth's state and a `claude_credentials` record per owner.
The application encrypts provider keys with Node/OpenSSL's standard
**AES-256-GCM**, using a random IV and a separately configured 32-byte encryption
key. Authenticated metadata binds the owner, credential revision, workspace,
and encryption-key ID to the ciphertext.

| Stored field | Purpose |
| --- | --- |
| `owner_id` | Stable internal account ID, with a foreign key to the auth user |
| `credential_version` | Revision used to prevent stale updates and deletion races |
| `status` | `ready`, `needs_attention`, or a non-secret `missing` tombstone |
| `encryption_key_id`, `ciphertext`, `iv`, `auth_tag` | Standard authenticated-encryption material |
| `display_suffix` | Short masked hint for the account page |
| `workspace_id` | Optional validated provider workspace context |
| `created_at`, `updated_at`, `validated_at` | Operational metadata |

`CREDENTIAL_ENCRYPTION_KEYS` contains the server's versioned encryption keys,
and `CREDENTIAL_ENCRYPTION_KEY_ID` selects the active version. These are protected
infrastructure secrets stored outside the database, such as sensitive Vercel
environment variables. They are not users' Anthropic API keys. `BETTER_AUTH_SECRET`
is separate auth infrastructure key material.

The authorized backend necessarily decrypts a saved key to call Anthropic. This
design protects stored values; it does not claim that a compromised backend or
an operator with both database and encryption-key access cannot recover them.
A one-way password hash could not serve this provider-authentication use case.

The account API returns only status, workspace, masked suffix, and timestamps.
There is no endpoint to retrieve plaintext. The key form clears its key input
after submission; it does not put the key into browser local storage or URLs.
The server does not log credential-form bodies or serialize raw provider errors.
The provider SDK has logging and tracing disabled for these clients.

### Encryption-key rotation

Add a new random encryption key to the versioned map and select its ID as active.
New saves use that version. Keep the old key material available until every
existing encrypted record that refers to it has been rewritten through a
controlled decrypt/re-encrypt operation or an intentional user replacement.

There is no automatic bulk rotation command in this phase. Removing an old
key prematurely makes its records unreadable; changing only the database's key
ID does not rotate a ciphertext. Preserve the required key versions when
restoring a database backup.

## Request routing and user isolation

Every Claude operation:

1. Verifies the MCP OAuth identity and required scope.
2. Resolves the owner from that identity.
3. Loads the owner's current saved credential and workspace selection.
4. Creates a new Anthropic client with the explicit credential.
5. Returns visible text or model metadata plus usage, without credentials or
   provider request headers.

There is no shared mutable SDK client, per-request mutation of `process.env`, or
fallback to a global `ANTHROPIC_API_KEY`. A missing key returns a repair error.
The transport fixes the provider origin to `https://api.anthropic.com`, refuses
redirects, and reasserts the selected owner's authorization/workspace headers.
Ambient SDK environment settings cannot substitute another key or workspace.

The current tool schemas expose no owner or credential selector. Future sessions,
artifacts, downloads, and jobs must apply the same owner checks before access.
A future CAD worker must receive authorized task inputs, not provider secrets.

## Replacement, deletion, and revocation

**Replacement:** read the current revision, validate the candidate without
changing it, then atomically save only if that revision is still current. A
failed validation leaves the old key intact. A concurrent replacement reports a
conflict instead of silently overwriting whichever change completed first.

**Delete saved key:** immediately clear ciphertext, IV, tag, encryption-key ID,
masked suffix, workspace, and validation timestamp. Keep only a non-secret
owner/revision tombstone so a previously started validation cannot restore the
deleted key. Subsequent inference requests fail until a new key is saved.
Already-running provider requests may have completed and may still be billed.
Deletion does not revoke the provider key at Anthropic.

Database backups, replicas, and recovery history follow the database provider's
retention policies. Clearing the active row does not promise instant erasure of
every infrastructure backup. Deleting an auth account cascades its active
credential row; a self-service account-deletion UI is not part of this phase.

**Provider rejection:** mark only the exact credential revision that was used.
An old request receiving a 401 cannot invalidate a key that was replaced while
it was running. Return an account-settings link and a provider-key error; do not
report that error as an invalid ChatGPT OAuth token.

**OAuth revocation and disconnect:** the OAuth library controls grant/token
lifecycle. A signed access token can remain valid until its expiry after a
refresh token is revoked, particularly for offline grants without a browser
session. Live user/client/session checks help where applicable, but are not a
claim of immediate invalidation of every issued JWT. Browser sign-out is also
not a guarantee that an offline OAuth connection has been revoked.

No verified ChatGPT disconnect event deletes the provider key in this phase.
Use the account page's explicit **Delete saved key** action to stop new Claude
inference immediately. Native disconnect, reconnect, and refresh behavior still
need to be tested against the deployed integration.

## Acceptance and deployment status

The implemented requirements have passing component, HTTP integration, and
browser tests for actual OAuth behavior, PKCE, key-setup enforcement, database
persistence, encrypted storage, owner/workspace binding, concurrent user
isolation, replacement/deletion races, safe errors, and missing-key behavior. See the [M1 matrix](M1-USER-KEYS.md#acceptance-and-evidence)
for executed versus pending checks. Simulated provider responses do not establish
live Anthropic billing or native ChatGPT compatibility.

The hosted M1 database and server secrets are not provisioned yet. Local code
and tests are not a deployed service. The existing public M0 probe remains
separate and functional. A real user key must be entered on the completed HTTPS
account page after deployment; it should never be supplied in chat to unblock
provisioning.

## Sources

- [OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth)
- [OpenAI plugin connection and refresh](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [Better Auth OAuth Provider](https://better-auth.com/docs/plugins/oauth-provider)
- [Better Auth OAuth sign-in flow](https://better-auth.com/docs/plugins/oauth-provider/sign-in-flow)
- [Anthropic Developer API keys and workspace selection](https://platform.claude.com/docs/en/manage-claude/api-keys)
- [Anthropic Models API](https://platform.claude.com/docs/en/api/models/list)
- [Anthropic errors](https://platform.claude.com/docs/en/api/errors)
- [OWASP secrets management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)

Anthropic's beta OAuth Linked Billing is a possible later alternative with
different eligibility and billing semantics. It is not a dependency or a silent
replacement for this requested per-user API-key flow.
