# Claude MCP

A lightweight Model Context Protocol (MCP) server that lets ChatGPT collaborate with Claude through the Anthropic API. Use Claude as an independent reviewer, a discussion partner, or a delegated creator without manually copying prompts and responses between applications.

**Status:** M0 file-transfer probe verified through the installed ChatGPT plugin. Ten executed native checks passed on December 28, 2026, including generated files up to 20 MiB and an STL edit-and-return roundtrip. The Claude collaboration and CAD workflows below are still planned. See the [M0 development and test plan](docs/M0-FILE-TRANSFER.md) and [compatibility report](docs/COMPATIBILITY.md) for the implemented probe and observed results.

## Current implementation: file-transfer probe

**Development endpoint:** https://claude-mcp-plum.vercel.app/mcp. Connect with **No authentication** when `PROBE_PUBLIC_MODE=true`. Public probe mode has no expiration; it stays enabled until you change the configuration and redeploy. See [connection instructions and measured results](docs/COMPATIBILITY.md).

The initial server tests file transport before adding Claude, a database, or a CAD engine. It exposes `ping`, `inspect_file`, `inspect_files`, and `return_test_file`. Inspection downloads actual bytes and reports their size and SHA-256; it does not store or echo uploaded contents. Returned artifacts are built-in synthetic fixtures.

```bash
npm ci
npm run check
npm run build
```

For local development, choose `PROBE_PUBLIC_MODE=true` or set `PROBE_BEARER_TOKEN`, and set `PROBE_PUBLIC_ORIGIN` as described in [.env.example](.env.example), then run `npm run dev`. A local `/mcp` endpoint is not automatically accessible to ChatGPT.

For a deployed server, run the direct SDK smoke test with `PROBE_URL` set to its HTTPS `/mcp` URL. `PROBE_BEARER_TOKEN` is unnecessary when `PROBE_PUBLIC_MODE=true`; `PROBE_REPORT_PATH` optionally saves the measured JSON report.

```bash
PROBE_URL=https://YOUR-DEPLOYMENT/mcp npm run smoke
```

**Native generated-file transfer is verified for this ChatGPT web Work session.** The installed plugin accepted fresh text, binary STL, source/STL/PNG batches, and generated 1/5/20 MiB files with matching byte counts and SHA-256 hashes. A returned PNG was visible, and a returned STL was downloaded from its resource link, edited locally, and sent back through the plugin with a matching hash. This establishes the file-transfer path needed for the next implementation phase. It does not establish automatic import of returned files as reusable ChatGPT attachments; the manual user-uploaded text control was not run. See the [native evidence](docs/evidence/m0-native-2026-12-28.json).

SDK and native tests remain separate in the report. Reuse the test prompts when verifying another ChatGPT surface or a changed file interface.

The default server requires a bearer token and fails closed when it is missing. Setting `PROBE_PUBLIC_MODE=true` enables persistent anonymous M0 file inspection. Ordinary source, STL, image, and other file bytes are accepted without a special marker. Built-in fixtures contain `CLAUDE_MCP_PROBE_V1` for diagnostics; its presence is reported, not required. The former `PROBE_PUBLIC_TEST_UNTIL` setting is removed; there is no timer to renew. This probe makes no Claude calls, including when an Anthropic key exists in the environment; Claude review and CAD generation remain future work.

Development deployments must not acquire automatic expiration dates or discretionary workflow limits unless the user requests them. Document actual provider and platform constraints explicitly. Proposed production defaults below are design options, not approved restrictions to silently enforce.

Large synthetic download fixtures are generated into `public/fixtures` at build time and served by Vercel's static CDN. They are not uploaded user models, and generated payload files are not committed to Git.

## Goals

- Start a focused discussion with Claude and continue it across multiple ChatGPT tool calls.
- Request an independent critique of an idea, code, document, image, or CAD model.
- Exchange source files, images, and generated artifacts, not just text descriptions.
- Return actionable written feedback and useful illustrations without automatically regenerating an artifact.
- Explicitly request an alternative design, revised model, or entirely new model when needed.
- Make Claude's API usage and estimated costs visible, with optional user-chosen budgets.

ChatGPT remains the primary conversational interface and decides whether to accept, challenge, or act on Claude's recommendations. Claude does not need to agree with ChatGPT.

## Example workflows

### Independent CAD review

1. ChatGPT designs a printable game organizer and sends the requirements, CAD source, model files, and available rendered views to Claude.
2. Claude reviews dimensions, tolerances, hinges, clearances, stackability, aesthetics, and printability. It returns prioritized findings, suggested changes, and annotated illustrations when useful.
3. ChatGPT asks follow-up questions or submits a revised design in the same discussion.
4. Only if explicitly requested, Claude generates a revised CAD source and the server builds and validates the requested STL or STEP files.

The original files remain unchanged. Feedback-only review never invokes the model-generation pipeline.

### Generate a model

Ask ChatGPT: “Have Claude design a support-free, stackable card organizer for sleeved cards. Provide editable parametric source, STEP and STL files.”

Claude proposes a design and writes source for a supported CAD engine. The execution layer builds the model, checks geometry, renders previews, and returns downloadable artifacts. ChatGPT can then inspect the result and request corrections in the same session.

### General-purpose collaboration

Ask ChatGPT to independently review a system design, critique a document, brainstorm alternatives, or challenge a conclusion. Claude retains the context of the discussion; ChatGPT can request further detail or present counterarguments without starting over.

## Proposed MCP interface

| Tool | Purpose |
| --- | --- |
| `ask_claude` | Start or continue a discussion; optionally attach files and request a review. Returns text and, when useful, illustrations. No CAD generation. |
| `generate_artifact` | Explicitly request a new or revised CAD artifact, using an existing discussion or a fresh prompt. |
| `get_session` | Inspect discussion history, associated artifacts, and cumulative usage. |
| `get_artifact` | Retrieve metadata or a fresh authorized download link for a stored artifact. |
| `delete_session` | Delete stored discussion data and associated artifacts. |

Tools may evolve during the compatibility spike. An asynchronous job status tool is only needed if generation cannot reliably complete within the client timeout.

## Architecture

```mermaid
flowchart LR
    U[User in ChatGPT] <--> G[ChatGPT]
    G <-->|MCP over HTTPS| M[Claude MCP]
    M <-->|Messages API| C[Claude Opus]
    M <--> S[(Session and private artifact storage)]
    M -->|Explicit generation only| W[Isolated CAD worker]
    W --> S
```

- Strict TypeScript, Node.js, official MCP and Anthropic SDKs.
- Remote Streamable HTTP MCP endpoint, initially targeting Vercel for the lightweight API.
- Default Claude model: `claude-opus-5-6`; configurable server-side.
- Durable conversation state and private object storage; no reliance on a long-running server process.
- A small, isolated CAD worker for rendering and export; a single engine first (proposed: CadQuery).
- No separate OpenAI API account required for ChatGPT to orchestrate a supported MCP integration.

## Costs and permissions

Anthropic API usage is billed separately from ChatGPT and Claude subscriptions. At standard global Opus 5.6 pricing, a review with 25k input and 10k output tokens costs about $0.30 before hosting, CAD compute, and caching adjustments. Real usage varies.

Return token usage and estimated charges after each call. Support optional budgets that the user chooses; do not impose arbitrary dollar caps, image-count caps, or automatic session deletion. Generation is opt-in; a request for feedback alone is not permission to generate revised models.

Uploaded content is sent to Anthropic as needed for the task. Keep API keys server-side, authenticate protected user operations, and keep artifacts private.

## Planned connection: each user supplies their Claude API key

**Requested M1 design; not implemented in the live file probe.** The Claude
integration will require each user to connect their own Anthropic Developer API key during
onboarding. ChatGPT uses OAuth to authenticate to this MCP service; its connection
flow opens our HTTPS setup page, where a signed-in user supplies the provider key.
The key is not entered in chat or passed as an MCP tool argument.

The backend validates the key through Anthropic's Models API, stores it encrypted
or in a managed secret store under that user, and reuses it for their later Claude
requests. A successful validation establishes current authentication/access, not
credit balance or guaranteed future inference. Returning users reuse their saved
credential. Users can replace or delete it; there is no arbitrary key-expiration
deadline and no fallback to a shared server key. If Anthropic requires workspace
selection for the supplied key, collect and save that context during setup.
Provider-imposed key expiration or revocation is reported when encountered.

ChatGPT receives OAuth tokens for this service, not the Anthropic key. See
[Authentication and user keys](docs/AUTH-AND-USER-KEYS.md) for the connection flow,
storage design, and acceptance tests.

## Implementation

See [Implementation plan](docs/IMPLEMENTATION.md) for the technical contracts, file exchange, execution boundaries, budget handling, test plan, and milestones.

M0 first verifies transport using the small file-transfer probe. M1 adds text-only multi-turn discussion; multimodal review and actual CAD generation follow in small increments. ChatGPT account/surface support and file round-tripping must be verified before promising seamless integration.

## References

- [Claude Messages API](https://platform.claude.com/docs/en/build-with-claude/working-with-messages)
- [Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview)
- [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [OpenAI plugin reference](https://developers.openai.com/plugins/reference)
- [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
