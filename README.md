# Claude MCP

A small Model Context Protocol (MCP) server that lets ChatGPT collaborate with
Claude through the Anthropic API. Each person connects their own Claude API key;
the backend stores it encrypted and uses it only for that account's requests.

**Current status, December 28, 2026:** the OAuth connection flow, account/key
management, encrypted per-user storage, and text collaboration are implemented.
**168 automated tests passed, with no skips, plus 9/9 Chromium user-flow checks.**
[GitHub CI passed](https://github.com/nick-cummings/claude-mcp/actions/runs/52425388229)
with PostgreSQL and the browser tests as well.
TypeScript and the build passed. Tests use real PostgreSQL and a simulated
Anthropic HTTP transport. The hosted account database
and secrets still need to be connected before the Claude endpoint can be enabled
and tested with ChatGPT and a real API key. This is not
yet a claim that native OAuth or paid Claude calls have succeeded. See the
[M1 implementation and test guide](docs/M1-USER-KEYS.md) and
[recorded test evidence](docs/evidence/m1-tests-2026-12-28.json).

The earlier **M0 file-transfer probe is live and independently verified**. Ten
executed checks through the installed ChatGPT plugin passed, including generated
files up to 20 MiB and an STL edit-and-return roundtrip. Its existing connection
continues to work. See [measured compatibility](docs/COMPATIBILITY.md).

## What works now

| Capability | Implementation |
| --- | --- |
| Required Claude key during connection | OAuth opens our sign-in page and requires a validated saved key before completing a new connection |
| Persistent key reuse | PostgreSQL stores an encrypted credential associated with the authenticated account |
| Key management | The account page shows masked status and supports validated replacement and deletion |
| Separate accounts | OAuth identifies the owner; tool arguments cannot select another user's credential |
| Workspace selection | Optional Anthropic workspace ID is saved and sent with that user's requests |
| Text collaboration | `ask_claude` accepts a question or an explicit sequence of earlier user/assistant turns |
| Provider transparency | Model listing returns available IDs and limits; replies include model, stop reason, and token usage |
| File transport testing | The separate M0 probe inspects actual uploaded bytes and returns synthetic fixtures |

CAD review with file attachments, illustrations, durable discussion history, and
CAD generation are later milestones. Text collaboration currently sends only the
messages explicitly supplied in the tool call; the server does not retain a
discussion transcript.

## Two endpoints

| Endpoint | Authentication | Purpose |
| --- | --- | --- |
| `/mcp` | No authentication while `PROBE_PUBLIC_MODE=true`; optional bearer token for SDK/local testing | Existing file-transfer probe; no Claude calls |
| `/claude/mcp` | OAuth | Per-user Claude interaction tools; requires account infrastructure to be configured |
| `/account/claude-key` | Signed-in browser session | Add, replace, or delete the account's Claude key |

The live probe is at
**https://claude-mcp-plum.vercel.app/mcp**. It has no expiration or trial window.
Enabling public probe mode does not make `/claude/mcp` public. If the account
infrastructure is absent or invalid, the Claude endpoint returns
`CLAUDE_SETUP_REQUIRED`; the existing probe remains available.

After deploying and configuring M1, add a connection using your deployment's
`/claude/mcp` URL and **OAuth**. The existing `/mcp` connection can remain installed
for file testing. A Claude API key is entered on the service's HTTPS account page,
not in chat, a tool argument, an OAuth client-secret field, or the repository.

## Connection experience

1. Start connecting Claude MCP from ChatGPT.
2. Sign in to a Claude MCP account, or create one with an email and password.
3. Add an Anthropic **Developer API key** and, when required, its workspace ID.
4. The backend validates access using Anthropic's Models API and stores the key
   encrypted. Validation does not generate a billed answer.
5. Approve the connection. ChatGPT receives this service's OAuth tokens, while
   the Anthropic key stays on the backend.

Returning users reuse their saved key. Replacement is validated before it takes
effect; failed validation preserves the previous key. Deletion removes the
active stored secret and blocks subsequent Claude requests. There is no
application-imposed key-expiration date. Anthropic's own credential policies
and revocation still apply.

Email addresses are currently account login identifiers, **not verified email
identities**. Email verification and password-recovery delivery are not
configured. See the [account and credential design](docs/AUTH-AND-USER-KEYS.md)
for the implemented protections and remaining deployment work.

## Implemented Claude tools

| Tool | Input | Result |
| --- | --- | --- |
| `get_connection_status` | No arguments | Masked saved-key status and an account-settings link; no provider request |
| `list_claude_models` | No arguments | Available model IDs, names, and provider-reported token limits; no generated answer |
| `ask_claude` | `model`, `messages`; optional `system` and `max_output_tokens` | Visible Claude text, model, stop reason, and token usage |

For example, after listing the models available to the connected account:

```json
{
  "model": "MODEL_ID_FROM_LIST_CLAUDE_MODELS",
  "messages": [
    {
      "role": "user",
      "content": "Independently review this organizer design description: a stackable card box with recessed hinge hardware and removable dividers. Identify likely tolerance and usability problems, and distinguish assumptions from conclusions."
    }
  ],
  "max_output_tokens": 4000
}
```

The example output allowance is a caller choice, not a server cap. Omit it to
use the selected model's published maximum. The service asks for an explicit
allowance if Anthropic does not publish one. The requested model is passed
explicitly; there is no hidden fallback to a different model.

For a follow-up, include the previous question, Claude's visible answer, and the
new question in `messages`. Only visible answer text is returned; thinking and
signature blocks are not exposed or saved as conversation turns.

## Run locally

Use Node.js 24 and PostgreSQL for the authenticated functionality.

```bash
npm ci
cp .env.example .env
```

Populate the local, gitignored `.env` with the database and authentication settings
listed in the [M1 setup guide](docs/M1-USER-KEYS.md#local-setup). Keep infrastructure
secrets private. User Claude keys are subsequently entered through the account
page and stored in the database, not in environment variables.

```bash
npm run db:migrate
npm run dev
```

Both commands load a local `.env` when it exists. Open
`http://127.0.0.1:3000/account/claude-key`. A localhost endpoint is not
automatically accessible to ChatGPT.

For the independent file probe alone, configure `PROBE_PUBLIC_MODE=true` or
`PROBE_BEARER_TOKEN`, plus `PROBE_PUBLIC_ORIGIN`; a database is unnecessary.

## Tests

```bash
npm run check
npm run build
```

Set `TEST_DATABASE_URL` to a disposable PostgreSQL database when running the
authentication and persistence tests. Each database test suite uses an isolated
schema. Without that variable, database-dependent suites are skipped; such a run
does not establish OAuth/database correctness. CI supplies PostgreSQL.

For the complete local gate, provide `TEST_DATABASE_URL`, install Chromium, and
run:

```bash
npx playwright install chromium
npm run check:all
```

`check:all` includes the database and browser flows and refuses to run without
the database variable. The tests use synthetic API keys and an injected Anthropic
HTTP transport; they do not consume Claude credits. The [M1 acceptance matrix](docs/M1-USER-KEYS.md#acceptance-and-evidence)
separates component tests, complete HTTP-flow tests, deployed checks, and native
ChatGPT verification.

The existing live probe can also be tested directly:

```bash
PROBE_URL=https://YOUR-DEPLOYMENT/mcp npm run smoke
```

`PROBE_BEARER_TOKEN` is unnecessary in explicitly enabled public mode.
`PROBE_REPORT_PATH` optionally records the SDK report. SDK success and native
ChatGPT file transfer remain separate evidence.

## Intended 3D workflow

The next stages build on the verified file path and the new credential layer:

1. ChatGPT sends requirements, CAD source, model files, and rendered views for
   an independent review of dimensions, tolerances, hinges, stackability, and
   printability.
2. Claude returns prioritized written feedback and useful illustrations.
3. ChatGPT discusses the findings or submits a revision.
4. **Only on explicit request**, a CAD worker builds a new or revised model and
   returns editable source and requested STL/STEP artifacts.

Feedback alone will not trigger CAD generation. The worker and artifact tools
are not implemented in this phase; see the [implementation roadmap](docs/IMPLEMENTATION.md).

## Costs and boundaries

Claude generation is billed through the saved Anthropic key. The current tool
returns actual token usage, not a calculated dollar charge. Model pricing and
account billing remain Anthropic's responsibility. Metadata validation is not a
credit-balance check or a guarantee that a later generation request will succeed.

There are no added trial windows, mandatory dollar budgets, automatic key
deletion deadlines, or application output-token caps. Documented provider and
hosting constraints still apply, including Vercel's 4.5 MB request-body ceiling
and the current deployment's 300-second function duration. The older file probe
uses remote download references rather than putting uploaded file bytes in its
JSON requests.

## Documentation

- [M1 implementation, setup, and test guide](docs/M1-USER-KEYS.md)
- [Authentication and per-user credentials](docs/AUTH-AND-USER-KEYS.md)
- [Implementation roadmap and future CAD contracts](docs/IMPLEMENTATION.md)
- [M0 file-transfer development plan](docs/M0-FILE-TRANSFER.md)
- [M0 measured compatibility report](docs/COMPATIBILITY.md)

## References

- [OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth)
- [Better Auth OAuth Provider](https://better-auth.com/docs/plugins/oauth-provider)
- [Anthropic Developer API keys](https://platform.claude.com/docs/en/manage-claude/api-keys)
- [Claude Messages API](https://platform.claude.com/docs/en/api/messages/create)
- [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [Vercel function limits](https://vercel.com/docs/functions/limitations)
