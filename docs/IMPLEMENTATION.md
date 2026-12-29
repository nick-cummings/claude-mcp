# Implementation and roadmap

The current modification is [M2: accountless connection relay](M2-CONNECTION-RELAY.md).
It supersedes the original account-oriented and durable-session roadmap. Claude
MCP should stay a small communication pipeline rather than become a project or
file-storage application. See the [verification report](M2-VERIFICATION.md) for
what has actually been tested.

## Current architecture

Strict TypeScript, Node.js 24, Express, the official MCP and Anthropic SDKs, Zod,
Vitest, and PostgreSQL through `pg`. The MCP SDK supplies OAuth endpoint handling;
the relay supplies persistent connection/grant state. There is no Better Auth,
email/password login, profile, password recovery, or external identity provider.

| Module | Responsibility |
| --- | --- |
| `src/auth/` | OAuth metadata, registration, PKCE, connection-bound codes/tokens, refresh, revocation, browser capability sessions |
| `src/account/` | Key-only connection and management pages; directory name retained to keep the change small |
| `src/credentials/` | Connection-bound encryption, validated replacement, deletion races, lazy key validation |
| `src/claude/` | Model metadata and explicit text-history requests; visible responses only |
| `src/runtime.ts` | Configuration aliases, database TLS, additive migrations, transactional key updates |
| `src/probe.ts`, `src/download.ts` | Independent existing M0 file-transfer probe |

`/claude/mcp` requires a connection OAuth token. `/mcp` retains its independent
probe configuration. Public probe mode cannot grant Claude access.

## Persistence boundary

Persist only the encrypted API key and protocol state needed to authorize/revoke
its use. Do not persist prompt/response content, discussion threads, projects,
models, or generated files. Callers provide the conversation context and input
references required for each request. Store credential revision/status and use/
validation timestamps for diagnostics and a possible future dormant-cleanup policy.

M2 adds `relay_*` tables. Old M1 account data is left inactive and unchanged; it
must not be copied into new connection IDs because encryption is bound to its
original owner/revision. Any later legacy-data cleanup is a separate explicit
operation. Connection deletion clears its secret and revokes its grants; it does
not assume a ChatGPT disconnect callback exists.

## Current tool contract

| Tool | Inputs | Behavior |
| --- | --- | --- |
| `get_connection_status` | `{}` | Safe credential status and connection settings URL; no provider call |
| `list_claude_models` | `{}` | Available models/limits through the connected key |
| `ask_claude` | `model`, `messages`, optional `system`, `max_output_tokens` | One requested reply with visible text and usage |

No API key, owner ID, connection selector, or durable session ID is accepted from
the model. Tool authorization selects the connection. Model IDs and optional
output budgets are explicit; no silent model substitution or added token cap.

## Next capability: file-informed independent review

Build on the measured M0 transport rather than inventing a durable artifact store.
The request should carry requirements, CAD/source files, model files, and rendered
views through supported download references. Inspect only supplied inputs, and
return prioritized findings with references to measurements/views. Distinguish
computed geometry, visual observations, assumptions, and unverified properties.

A review may return lightweight illustrations when useful. Review alone does not
authorize generating replacement source, modifying a supplied model, or exporting
new STL/STEP. Keep original files in the caller's workspace; the relay should not
retain a project copy. Any temporary processing files need a narrowly scoped,
documented lifecycle before this feature ships.

## Separate capability: requested generation or revision

Add a generation tool only when an isolated CAD worker and artifact-return path
are implemented and verified. Inputs should include the description, requirements,
source/reference files, explicit create/revise mode, selected model, and requested
output formats. Return editable source and only the requested exports, accompanied
by deterministic validation and clear limitations.

Prefer one supported parametric engine initially. Do not implement general shell
execution, autonomous agent loops, multiple CAD engines, background queues, or
stored project history before a concrete need arises. A worker may need temporary
job state if measured hosting/client timeouts require it; that is a later design
choice, not an implicit persistent account system.

## Later maintenance

The suggested 30-day dormant-key/session deletion remains deferred. Before adding
it, define what activity counts, how active grants are revoked, what the user sees
on reconnect, and how secret deletion is verified. Do not silently add a trial
window or deployment expiry. Key validation checks freshness, not connection age.

## Acceptance order

1. Synthetic unit, PostgreSQL, full HTTP, and actual Chromium tests.
2. Hosted CI and preview metadata; preserve the production probe.
3. Native ChatGPT OAuth on a browser-safe host, then status/model metadata.
4. An explicitly requested, small live Claude reply using the user's key.
5. Separate file-review and CAD tests when those capabilities exist.

Do not report SDK/browser simulation as native ChatGPT success, or successful
Models metadata as proof of inference credits, CAD correctness, or artifact
transport through the future Claude tool.
