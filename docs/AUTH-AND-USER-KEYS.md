# Connection flow and per-user Claude API keys

**Status: M1 design decision, December 28, 2026. Not implemented or deployed.**
The current M0 file-transfer probe remains the verified implementation described
in [COMPATIBILITY.md](COMPATIBILITY.md).

## Decision

Each user supplies their own Anthropic Developer API key when connecting the
Claude integration. Store it securely on the backend, associate it with that
authenticated user, and reuse it for their subsequent Claude interactions.
Returning users do not need to paste the same key for each chat or reconnect.

Require key setup before completing a new user's Claude connection. This is the
user-requested product requirement, not a trial window or automatic shutdown.
Do not add an application-imposed key expiration, mandatory budget, or automatic
deletion deadline. Anthropic's actual credential policies and the key owner's
choices still apply.

## Two separate credentials

| Credential | Used by | Purpose |
| --- | --- | --- |
| Our service's OAuth token | ChatGPT calling Claude MCP | Identify the connected user and authorize access to that user's sessions and files |
| User's Anthropic API key | Claude MCP calling Anthropic | Run Claude requests under the account/workspace represented by that key |

The Claude key is not the MCP bearer token, OAuth client secret, or user identity.
It is never supplied through a chat message or an MCP tool argument. The model
does not receive it in tool results or prompts.

OpenAI's supported authenticated connection uses OAuth 2.1; ChatGPT does not
present arbitrary customer API keys to an MCP server. Collect the downstream
Claude credential on our HTTPS account/setup page within the authorization
journey. Use an established OAuth/OIDC provider or implementation that supports
the MCP contract rather than inventing a new authentication protocol.

## User connection experience

1. The user selects **Connect** for Claude MCP. ChatGPT starts the supported OAuth
   authorization flow and opens our sign-in/setup experience.
2. The user signs in. Resolve an internal owner ID from the verified identity's
   issuer and subject. An email, chat ID, caller-supplied user ID, or API key does
   not establish ownership.
3. If the account has no usable saved credential, show a required **Claude API
   key** field. Explain that the bridge will use this key for the user's requested
   Claude interactions. Offer workspace selection when the key requires it.
4. Submit the candidate over HTTPS directly to the backend. Validate it through
   an authenticated provider metadata request, such as the Models API. Validation
   establishes current authentication/access; it does not guarantee available
   credit, model permissions, or success of a future generation request. Do not
   perform a billed sample generation merely to validate a key.
5. Save the credential securely under that owner, then complete the pending OAuth
   authorization through the provider/library. Bind setup to the authenticated
   browser session and pending authorization transaction; never trust a supplied
   return URL or owner selector.
6. ChatGPT receives our service's token and uses it on later MCP requests. The
   Claude key stays on the backend.
7. On reconnect, reuse the existing owner and stored key. Ask for a replacement
   only when it is missing or has been identified as unusable.

OAuth discovery and bootstrap endpoints remain accessible as required by the
protocol. The authenticated MCP calls and user account/credential operations
verify their respective tokens or browser sessions. An established OAuth
implementation handles authorization code, PKCE, callback, state, and token
lifecycle requirements. Normal token refresh is separate from the removed M0
deployment expiration.

### Provider key and workspace handling

Request an Anthropic **Developer API key**, not an Admin API key. A key can be
scoped to one workspace or to the organization. An organization-scoped key
requires a workspace ID on Claude API requests; save that selection with the
credential and send the documented `anthropic-workspace-id` header. A
workspace-scoped key can omit the header. Validate the selected workspace with
the candidate key instead of assuming a deployment-wide workspace.

Distinguish a rejected credential from a required workspace, insufficient
permissions, provider outage, rate limit, or billing error. A failed validation
request must not overwrite a previously usable saved key.

## Durable storage

Use a managed secret store, or authenticated encryption through an established
library backed by a separately managed encryption key. Reuse the planned
database for user ownership and credential metadata. Database disk encryption
alone is not the entire credential-storage design.

A minimal credential record contains:

| Field | Meaning |
| --- | --- |
| `owner_id` | Internal owner derived from authenticated identity |
| `secret_ref` or encrypted secret | Managed-store reference or protected credential payload |
| `workspace_id` | Optional selected Anthropic workspace |
| `display_suffix` | Short masked identifier for the account page |
| `credential_version` | Identifies the active replacement/version |
| `status` | Whether the credential is usable or needs attention |
| `created_at`, `updated_at`, `validated_at` | Operational metadata |

Keep encryption keys outside the credential database, preferably in a managed
key service. If encrypted columns are chosen, use the library's standard
authenticated-encryption format and preserve the metadata required for rotation.
Do not create a custom encryption scheme. Restrict decryption to the backend
workload that calls Anthropic, and audit credential changes without secret values.

The backend must recover the key to send provider requests, so a one-way password
hash cannot replace encrypted storage. Encryption protects stored values; the
authorized backend necessarily has access while using a key. Do not claim that
no backend component or privileged operator could ever access it.

The key entry page uses a password-style input and a protected server submission.
Do not put keys in URLs, browser local storage, analytics, request-body logs,
traces, exception dumps, tool schemas/results, transcripts, repository files,
public object storage, or generated CAD code. After saving, return only masked
status metadata. Do not provide a read-back endpoint for the full plaintext key.

## Request routing and user isolation

For every Claude operation:

1. Verify the MCP OAuth token and resolve the owner from its trusted identity.
2. Authorize every referenced session, artifact, and job against that owner.
3. Load that owner's active credential and workspace selection.
4. Supply the credential explicitly to the Anthropic SDK for this request.
5. Return Claude's visible result and usage, with no credentials or raw provider
   request headers in the response.

Do not mutate a global SDK client or `process.env` to switch users. Do not select
credentials from a model-supplied owner/key ID. A missing or unusable user key
must never fall back to a shared `ANTHROPIC_API_KEY` and charge the operator.
Infrastructure secrets belong in deployment configuration; users' credentials
are durable per-user records, not a growing set of Vercel environment variables.

Keep provider credentials out of the CAD worker. A worker receives authorized
input artifacts and execution instructions, not the user's Claude key. If work
is queued later, recheck owner authorization and credential state when starting
each provider call instead of embedding a key in the job payload.

## Replacement, deletion, and errors

- **Replace:** validate the candidate and workspace, then atomically activate the
  new credential. Failed replacement preserves the existing key.
- **Delete saved key:** immediately prevent subsequent Claude calls and delete
  the active stored secret. If the secret store deletes asynchronously, tombstone
  the credential and retry deletion until it completes; disabling use alone is
  not completion of a delete request. Discussions and artifacts have their own
  deletion controls. Explain backup handling rather than promising instant
  erasure from every infrastructure copy.
- **Provider revocation or expiration:** mark the credential as needing attention
  and return a settings link and a specific provider-credential error. Do not
  mislabel it as an invalid ChatGPT OAuth token. Provider requests already in
  flight may have completed; deleting a key cannot reverse billed work.
- **Disconnect:** revoking the MCP connection ends that connection's access.
  Do not assume that a ChatGPT disconnect automatically notifies our backend or
  deletes the saved key. Provide explicit account-page deletion and document
  any reliable disconnect-event behavior only after testing it.
- **Retention:** reuse the saved credential until the user replaces/deletes it
  or the provider makes it unusable. No arbitrary application expiry is added.

The settings page should show connection/key status, a masked identifier,
workspace when applicable, and **Replace key** / **Delete saved key** actions.
Credentials are managed through this page, not conversational tool calls.

## Acceptance criteria

- A new user cannot finish the Claude connection without supplying and saving a
  usable key; the setup form is bound to the authenticated account and OAuth flow.
- Reconnection and a backend restart preserve the account-to-key association.
- Concurrent users A and B call Anthropic with their respective credentials;
  neither session/artifact IDs nor caller arguments can select the other's key.
- Workspace-specific and organization-scoped keys use the correct workspace
  handling; permission/workspace errors are distinguished from invalid keys.
- A missing key never falls back to an operator credential, including when an
  `ANTHROPIC_API_KEY` environment variable exists.
- Replacement is atomic, deletion stops new calls, and revoked keys produce a
  useful repair path without deleting unrelated user content.
- Logs, traces, OAuth redirects, tool results, provider errors, and stored
  transcripts contain no key values. Credential-at-rest protection and access
  controls are verified using established libraries/services.
- Native ChatGPT connection, disconnect/reconnect, token refresh, and one
  explicitly authorized Claude call are tested after the implementation exists.
  Mocked provider tests use fake credentials and incur no Claude charges.

## Implementation scope and next decisions

The M1 implementation needs an OAuth/OIDC provider compatible with ChatGPT's MCP
connection contract, a small sign-in/key-management page, durable identity and
credential storage, and per-request Anthropic client construction. Choose the
identity provider and secret-storage implementation as concrete infrastructure
decisions; this document does not provision them or alter the running probe.

Anthropic also documents a beta OAuth Linked Billing option. It has organization
eligibility and billing semantics distinct from direct use of a customer's key.
It is a possible later alternative, not a dependency or silent replacement for
this requested bring-your-own-key design. Signing in with Claude alone is an
identity feature and does not by itself authorize inference billing.

## Sources checked December 28, 2026

- [OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth)
- [OpenAI plugin connection and refresh](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [Anthropic Developer API keys, SDK use, and workspace selection](https://platform.claude.com/docs/en/manage-claude/api-keys)
- [Anthropic Models API](https://platform.claude.com/docs/en/api/models/list)
- [OWASP secrets management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)
- [Claude Platform OAuth](https://platform.claude.com/docs/en/manage-claude/oauth-apps/overview)
- [Anthropic Linked Billing](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing)
- [Sign in with Claude](https://platform.claude.com/docs/en/manage-claude/oauth-apps/sign-in-with-claude)
