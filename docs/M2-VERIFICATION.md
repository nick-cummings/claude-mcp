# M2 verification report — December 29, 2026

The accountless connection relay is implemented. **The final local gate passed:
220 automated tests, zero failures or skips, 13 actual Chromium flow checks,
strict TypeScript, and the build.** [Machine-readable evidence](evidence/m2-tests-2026-12-29.json)
records the test breakdown. Hosted/native outcomes are separate below.

## Changes verified locally

The password/account dependency was removed. OAuth now identifies an opaque
connection and uses the pinned MCP SDK's standard handlers. The browser asks only
for the Anthropic key and optional workspace ID, with client/callback details and
explicit consent. New authorization always creates a separate connection; refresh
reuses its encrypted key. No user profile, account password, transcript, project,
or model-file storage was added.

Encrypted keys keep their owner/revision binding, compare-and-swap replacement,
and deletion-race protection. A new key is validated before replacement takes
effect. Explicit connection deletion clears the key and revokes its grants
atomically. Legacy M1 tables and test-account data are untouched by the migration.

Lazy key revalidation runs on next provider use after the configured cadence
(default: 24 hours); successful usage updates credential validation/use timestamps.
401 marks only the affected revision invalid. Billing, permissions, rate limits,
and outages are distinguished. No 30-day cleanup, connection expiry, trial window,
background validation job, or output-token quota was added.

The browser management capability lasts 24 hours; access tokens 1 hour, authorization
codes 5 minutes, pending browser authorization 10 minutes. These are protocol/session
lifetimes. The connection and rotating refresh grant do not have an automatic
age/dormancy cutoff. The SDK's process-local OAuth rate counters are disabled;
this change does not configure new hosting or edge limits.

## Actual local test results

| Suite | Passed |
| --- | ---: |
| HTTP/MCP connection integration | 23 |
| OAuth provider/store and SDK handlers | 41 |
| Real PostgreSQL credential persistence | 12 |
| Credential lifecycle/validation races | 41 |
| Anthropic provider adapter | 28 |
| Deployment configuration | 15 |
| Existing download regression tests | 45 |
| Existing probe regression tests | 15 |
| **Vitest total** | **220** |
| **Chromium flow groups** | **13** |

Environment: Node 24.24.0, disposable PostgreSQL 18.7, Chromium 158.0.8127.0.
The container isolates loopback networking between tool executions, so a
scratch-only wrapper ran PostgreSQL and the test command as child processes in
one environment. It is not a project/runtime dependency. CI uses its existing
PostgreSQL 18 service and Playwright-installed Chromium.

The combined gate ran TypeScript, `test:db` with JSON evidence, `test:browser`, and
`build`. The local build compiled and generated seven probe fixtures; it skipped
live migrations because no deployment credentials were supplied. SQL suites
separately ran actual fresh/repeated migrations and transaction tests against
PostgreSQL. No production or preview secret was read, generated, or changed.

### Browser regression that previously failed

Actual Chromium top-level navigation followed an HTTP 302 from the authorize
endpoint to the HTML connection form. It also worked when the navigation sent
`Accept: application/json` and when a synthetic stale legacy session cookie was
present. It did not render a JSON redirect instruction. The form contained no
email/username/account-password input. The key-submit action was disabled while
empty. A rejected synthetic key was cleared and created no durable connection.

A successful injected key validation completed PKCE OAuth and yielded tokens
usable by the local MCP SDK. Additional browser checks covered cancellation,
masked/mobile settings, failed/successful replacement, independent connections,
deleting one without affecting another, and fresh re-enrollment. There were no
page JavaScript errors, key-bearing URLs, or external browser requests.

### Isolation and failure behavior

Tests exercised exact client/callback/resource binding, PKCE rejection, one-time
codes, refresh rotation/replay revocation, scope narrowing, hashed token storage,
connection deletion, same-origin/CSRF checks, and sanitized database outages.
Credential tests exercised encryption ownership, failed replacement, pending
save/delete races, delayed 401 and delayed-success behavior, stale validation,
and transient/billing errors. The production-probe code path continued to work
without relay infrastructure.

**Live Anthropic calls: 0.** Provider responses, including a text completion in
HTTP tests, came from the injected synthetic transport. Tests did not use the
user's dummy account/password or any real Anthropic key. A mocked completion
proves request/response wiring, not real model access or available credits.

## Hosted verification

Code commit: [`1a3dde1`](https://github.com/nick-cummings/claude-mcp/commit/1a3dde1f3dd14f7d7c4909e028293f220d3f51a6).
Both hosted [PR CI](https://github.com/nick-cummings/claude-mcp/actions/runs/52615394133)
and [push CI](https://github.com/nick-cummings/claude-mcp/actions/runs/52615380307)
completed successfully, including PostgreSQL tests, standard Playwright Chromium
installation, browser flows, strict TypeScript, and the build.

Preview deployment `dpl_7SSyfcYdN2UBJKZzd6WcSKp7e6Qi` is READY and serves that
code at the existing stable branch hostname. Its build log confirms the additive
connection/credential migration completed. Schema-only inspection found all eight
new `relay_*` tables alongside the legacy tables on Neon `m1-oauth-test`
(`br-dry-violet-bljimews`), project `muddy-butterfly-61862770`. No application rows
or secrets were read for this inspection.

| Actual unauthenticated preview request | Result |
| --- | --- |
| `/healthz` | 200; phase M2, configured true, configuration error false |
| `/.well-known/oauth-protected-resource/claude/mcp` | 200; correct preview resource and authorization server |
| `/.well-known/oauth-authorization-server/api/auth` | 200; code + refresh grants, public-client `none`, PKCE S256 |
| `/claude/mcp` | 401 with the expected Bearer resource-metadata challenge |
| `/connection` | 200 HTML with connection instructions and no password form |
| `/sign-in` | 410 HTML explaining that password sign-in was removed |
| `/api/auth/oauth2/authorize?client_id=synthetic-readonly-connectivity-check` | 400 `invalid_client` / `Invalid client_id` |

The final lookup is a deliberate **read-only runtime database check**: the
application queries its OAuth client table and finds no such client. It creates
no authorization request, registration, connection, or grant. Combined with the
schema/build evidence, it verifies the deployed app-to-database read path beyond
static metadata or the Neon connector's independent SQL access. It does not test
live credential enrollment, token exchange, or provider access.

Production remained READY at the exact previous deployment
`dpl_3mFDxfLs85m9zEpFUn1XnAzA3GTa`, commit
`a2e4dc007c7e431cf92e5de9b7b1355657003df5`, serving the M0 probe.
The preview reused its existing five variables. No infrastructure credential or
protection exception was created or changed. `BETTER_AUTH_URL` remains a supported
origin alias; the old signing secret is unused.

## Native test instructions and remaining limits

Exact existing preview MCP URL:

`https://claude-mcp-git-feat-m1-u-b7a3ad-nick-cummings-projects-beae60b9.vercel.app/claude/mcp`

1. **First ensure Chrome no longer flags the host.** Do not bypass its warning or
   enter an API key while it remains Dangerous. This implementation does not
   establish the cause of that warning or prove it has been cleared.
2. Use a fresh native Streamable HTTP MCP connection with the URL above and
   OAuth. A previous M1 registration belongs to the removed account auth system;
   creating a new connection avoids cached client/grant metadata. Keep the
   separate production `/mcp` probe installed.
3. Choose Authenticate. The expected page is **Connect Claude**, showing an
   Anthropic key field and optional workspace, with no login or registration.
   Without entering a key, this tests navigation only; Cancel should return an
   OAuth cancellation and tools remain unavailable.
4. On a browser-safe host, enter a key in that browser form and choose
   **Validate key and connect**. It should return to ChatGPT and expose tools.
5. Ask ChatGPT to run `get_connection_status`, then `list_claude_models`. The
   first checks the OAuth connection and saved status; the second proves actual
   provider metadata access, not inference credits.
6. Explicitly request a small `ask_claude` reply with one returned model ID.
   That is the first real billable model test. Inspect returned text/model/usage.
7. For management testing, open `/connection` in the same browser within 24 hours.
   Replacement should retain the old key if validation fails. Deleting the
   connection should stop subsequent calls; reconnecting requires entering a key.

Native ChatGPT OAuth, real Anthropic key validation, and a real Claude completion
remain unverified until performed. File-informed Claude review, illustrations,
and CAD/STL generation are not implemented by M2 and are not implied by these
OAuth tests. The 30-day dormant cleanup remains deferred.
