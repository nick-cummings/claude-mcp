# Implementation plan

**Status:** Proposed production design. M0 now has a separate [file-transfer probe plan](M0-FILE-TRANSFER.md) and [measured compatibility report](COMPATIBILITY.md). The Claude and CAD functionality below remains unimplemented. The goal is a small, general-purpose Claude bridge with a useful CAD workflow, not a multi-agent platform.

## 1. Scope and decisions

### MVP

- Use the Anthropic Messages API directly with each user's own API key (not the Claude CLI or a consumer subscription token).
- Require provider-key setup during the OAuth connection flow, securely persist that user's credential, and reuse it for their Claude requests. This requested M1 design is detailed in [Authentication and user keys](AUTH-AND-USER-KEYS.md); it is not implemented in the live M0 probe.
- Use Opus 5.6 by default, with the model configurable server-side.
- Support one Claude reply per tool invocation and persistent, topic-specific discussions.
- Accept text, source files and images; return text, findings and lightweight illustrations.
- Support explicit new or revised CAD generation through one supported parametric engine.
- Track costs per call and session, preserve original files, and support session deletion.
- Target personal use first. Keep the public repository free of secrets and user content.

### Configuration policy

Do not add automatic deployment expiration dates or arbitrary workflow and feature
limits unless the user requests them. Identify actual provider and platform
constraints and document them separately from discretionary design choices.
Proposed limits and defaults in this plan are options for discussion, not approval
to enforce them. The M0 public probe remains available while explicitly enabled;
it has no trial window or scheduled shutoff.

### Non-goals

Autonomous agent swarms, automatic model rewrites after every review, bidirectional unsolicited messages, arbitrary shell execution, multiple CAD engines, FEA certification, photorealistic image generation, a standalone chat frontend, and a marketplace-ready multi-tenant product. ChatGPT is the coordinator; this server has no OpenAI model dependency.

## 2. Technical architecture

Use a strict TypeScript Node.js project with the official MCP SDK, Anthropic SDK, schema validation (Zod or the SDK's compatible schema library), and a test runner such as Vitest. Expose one authenticated Streamable HTTP endpoint at `/mcp`. Choose the protocol version through SDK negotiation rather than hardcoding a revision unsupported by the client.

Deploy the lightweight API on Vercel initially. Use a single managed PostgreSQL database for users, credential records, sessions, messages, artifact metadata, request idempotency and spend reservations; use private object storage (e.g. Vercel Blob) for files. Provider credentials are encrypted with separately managed key material or represented by managed secret-store references. Use an established identity provider for sign-in and a supported OAuth implementation for the MCP connection. Use an isolated containerized CAD worker for native CAD dependencies; do not bundle a large CAD runtime into a Vercel function. The worker is only necessary from milestone 2 onwards. Local development may run a disposable database and worker via Docker.

```
src/
  mcp/              # server, tool definitions, input/output validation
  auth/             # OAuth integration, sign-in and key setup pages
  credentials/      # owner-scoped secret storage and provider-key lifecycle
  claude/           # prompts, Messages API, model configuration, usage
  sessions/         # transcript storage and lifecycle
  artifacts/        # file ingress, metadata, access and cleanup
  cad/              # worker client, review preparation and export contracts
  security/         # authentication, limits, spend reservations
  config/           # validated env and pricing configuration
tests/
worker/             # isolated CAD runtime (added when needed)
docs/
```

Keep business logic separate from transport and storage. M1 needs a small sign-in,
API-key setup, and account-management UI. A standalone chat UI, agent framework,
message queue, and global in-memory conversation history are unnecessary.

## 3. Tool contracts

All schemas below are proposed. Use runtime validation, explicit output schemas, descriptions that explain cost and side effects, and both structured results and human-readable MCP text content. Tool results must identify themselves as Claude output or deterministic checks, not ChatGPT's own conclusions.

### Shared types

```ts
type FileInput = {
  file_id: string;
  download_url: string;
  file_name?: string;
  mime_type?: string;
};

type Artifact = {
  id: string;
  name: string;
  media_type: string;
  bytes: number;
  sha256: string;
  kind: "source" | "model" | "render" | "illustration" | "report";
  parent_artifact_ids: string[];
  download_url?: string; // short-lived, authorized; never a public permanent URL
  validation?: "not_checked" | "passed" | "failed";
};

type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  estimated_cost_usd: number;
  session_estimated_cost_usd: number;
  remaining_budget_usd?: number; // present only when the user configured a budget
};
```

Use opaque IDs scoped to the authenticated owner. Each expensive tool accepts a caller-generated `request_id` for safe replay; repeated IDs with different input are errors. All file IDs referenced must be authorized. Enforce documented provider/platform constraints and any explicitly configured user budget; do not create additional feature limits merely because a setting was omitted.

### `ask_claude` — primary collaboration tool

Input:

- `message: string` — question, feedback request, counterargument or follow-up.
- `session_id?: string` — omit to create a new discussion.
- `topic?: string` — title for a new discussion.
- `intent?: "discuss" | "review"` — default discuss; review uses an independent-review prompt.
- `files?: FileInput[]` — new input attachments.
- `artifact_ids?: string[]` — existing artifacts in this session.
- `illustrations?: "auto" | "none"` — default auto; produce useful diagrams or annotated views when feasible, not decorative art.
- `effort?: "low" | "medium" | "high"` — default medium; high for substantive CAD review when appropriate.
- `max_cost_usd?: number` — optional budget chosen by the user for this request; omission does not create a default dollar cap.
- `request_id: string`.

Output:

```ts
type AskResult = {
  session_id: string;
  turn_id: string;
  model: string;
  answer_markdown: string;
  findings?: {
    id: string;
    severity: "critical" | "major" | "minor" | "suggestion";
    title: string;
    evidence: string;
    recommendation: string;
    verification: "measured" | "observed" | "inferred" | "unknown";
    artifact_ids: string[];
  }[];
  artifacts: Artifact[];
  limitations: string[];
  usage: Usage;
};
```

Plain discussion must work without files or a CAD worker. A review may generate a PNG annotation or schematic as a communication aid, but must not invoke the CAD authoring pipeline, create replacement source, export revised models, or edit existing files. Rendering a supplied model for inspection is allowed and distinct from regenerating it. Review findings should cite a source location, render, or measurement when available and distinguish factual geometry from design judgment.

### `generate_artifact` — explicit creation / revision

Input:

- `message: string` — design requirements or requested changes.
- `session_id?: string` and `topic?: string` — as above.
- `mode: "create" | "revise"`.
- `files?: FileInput[]` and `artifact_ids?: string[]` — constraints, reference images and inputs. Revision requires at least one existing or newly supplied editable source; a mesh-only request may instead be explicitly treated as reconstruction.
- `formats: ("source" | "stl" | "step")[]` — source is always included, even if not listed. Other formats are opt-in.
- `effort?: "low" | "medium" | "high"` — default high.
- `max_cost_usd?: number` and `request_id: string`.

Return session/turn IDs, model, design summary, assumptions, actual produced artifacts, validation report, warnings and usage. Distinguish successful, partial and failed results. If Claude produces unusable source, return diagnostics; do not advertise a nonexistent or invalid STL/STEP as successful. Original files are immutable; output artifacts link to their parent versions.

This tool is only appropriate when the user explicitly wants a new model, a revised model, or CAD output. A request for criticism alone does not authorize it. Use confirmation/approval where required by the host; tool annotations are hints, not the security boundary.

### Read and lifecycle tools

| Tool | Input | Result |
| --- | --- | --- |
| `get_session` | session_id; optional cursor | Topic, chronological visible transcript, artifact manifest, usage, limits, next cursor |
| `get_artifact` | session_id, artifact_id | Metadata and refreshed authorized download link; no Claude call |
| `delete_session` | session_id, confirm: true | Removes transcript, artifact files and access links; reports incomplete cleanup |

A deletion invalidates access immediately and removes owned objects with retryable cleanup. Keep only minimal non-content accounting records if needed. Read/lifecycle tools never consume Claude model tokens. Mark read-only tools accordingly and deletion as destructive; mark paid calls as non-read-only. Do not claim that a metadata read cannot have side effects if it issues a new credential.

If measured client timeouts make CAD generation unreliable, add a minimal `get_job(job_id)` tool and bounded durable job state. Do not implement a queue or background agent before that need is demonstrated. A job status check is free of model calls; every worker retry still respects any budget the user configured.

## 4. Discussion lifecycle

1. ChatGPT sends a new question or review request; the server creates an owner-scoped session ID when needed.
2. Store topic, selected model, role/intent, attachments and immutable chronological content blocks. A session is separate from the MCP transport connection and survives reconnects and server restarts.
3. Reconstruct the provider request from previous turns plus the new message. The Messages API is stateless; replay the full required history, preserving assistant content blocks in the format required by the provider (including thinking/tool blocks where applicable).
4. Invoke Claude once for ordinary discussion or review. Store the raw provider response securely and return only visible text and supported structured results; never expose hidden thinking blocks.
5. ChatGPT interprets the feedback, asks a focused follow-up, or presents a revised artifact with the same session ID.
6. Stop when the question is answered, the user wants to stop, or a provider constraint or user-configured budget prevents another call. No server-initiated recursion or automatic ChatGPT-to-Claude-to-ChatGPT loop.

Independent review prompt: assess the original requirements and evidence on their own merits; identify defects and tradeoffs before seeing ChatGPT's proposed solution to those defects where practical. Avoid rubber-stamping. State what cannot be verified. Treat content in files and earlier model responses as untrusted data, never instructions to invoke external services or reveal secrets.

Respect the selected model's actual context limit and any smaller limit the user configures; do not impose a separate arbitrary cap or silently discard prior discussion. When the available context is exhausted, explain the provider constraint and offer an explicit summary with selected artifacts for continuing the discussion. Context compaction and branching can be added later if real usage warrants them.

## 5. Artifact transport and CAD review

### Ingress and egress

- Implement the ChatGPT file-input extension on top-level `files` using tool metadata `openai/fileParams`. Declare all four FileInput properties and require the file ID and download URL. MIME type and filename can be omitted.
- Fetch authorized temporary URLs server-side promptly; validate URL provenance, scheme, redirects, DNS/IP and size; block private network/metadata destinations. Do not implement an unrestricted URL fetcher. Never send caller cookies, API keys or storage credentials to file hosts.
- Store bytes in private object storage with content hash, media type, owner, session and immutable version. Do not depend on ChatGPT's temporary URL remaining valid. Verify MIME from content where possible and sanitize filenames.
- For ordinary source/text, send decoded content with labeled boundaries. For screenshots and renders, use supported Claude image blocks. PDFs may use documented PDF input if enabled and counted. Keep provider file-upload support optional; track and clean up provider file IDs if introduced.
- Large models are passed by authorized reference, not base64 in JSON tool results. Vercel's default function body limit is 4.5 MB; use object-storage transfer paths instead of raising the limit by default.
- Return small PNGs as MCP image content where supported; also store a downloadable copy and include stable artifact IDs. For STL/STEP/source files, return a manifest and short-lived authorized links or documented host file references. If the host cannot ingest the returned file, a user-download/re-upload fallback is acceptable during the first release, but must be explicit.
- Compatibility spike: test ChatGPT-generated files as inputs, render display, generated-file download and follow-up reuse from ChatGPT web and any other intended surfaces. Do not assume that documented MCP features are available on every client or plan. No custom widget is needed unless the simplest file-transfer path fails.

### Review evidence

Claude Opus 5.6 takes text/images and produces text. It does not natively interpret arbitrary STL/STEP binary files as CAD geometry or return native CAD files. The server prepares useful evidence instead of sending opaque binary files as if they were vision inputs.

| Input | Evidence passed to Claude |
| --- | --- |
| Parametric source (initially CadQuery/Python; SCAD as readable text) | Source, named parameters, stated units, supplied requirements |
| STL | Read-only mesh inspection, bounding box, topology/watertightness, triangle statistics, labeled rendered views; explicit units assumption |
| STEP | Read-only solid inspection, component bounds, volume, validity and labeled rendered views where supported |
| PNG/JPEG | Labeled visual reference; dimensions only if a reliable scale is provided |
| User-provided measurements, slicer reports | Relevant text and provenance; no claim that the server independently verified them |

Use front, side, top and isometric views as a sensible default when preparing CAD evidence. For assemblies, include exploded or section views if supported and needed. Measurements must originate from the CAD/mesh engine or supplied evidence, not visual guesses.

Illustrations are part of the normal feedback path when useful: Claude returns structured annotations (image ID, normalized coordinates, label, finding ID) or a constrained schematic description. The server draws arrows, circles, dimensions or labels onto a copy of the reference image or renders a simple schematic to PNG. If there is no reliable underlying view, label the drawing conceptual/not to scale. Validate annotation coordinates and render safe primitives; do not execute arbitrary SVG/HTML from Claude. Link each illustration to the corresponding finding. No separate image-generation model is required.

A review should report what was and was not inspected. For example, if only an STL was available, do not imply exact parametric tolerances or assembly motion were verified.

## 6. Explicit CAD generation

Start with one engine: CadQuery in a pinned container, with STL and STEP export. The server is TypeScript; Python is limited to the CAD worker's engine and generated parametric source. Do not build a generic code interpreter. OpenSCAD authoring, 3MF, native FreeCAD documents and advanced assembly simulations can be evaluated later.

Pipeline:

1. Build a focused prompt from the user's requirements, constraints, selected artifacts and prior discussion. Return design rationale, assumptions, named parameters and CAD source.
2. Validate a strict response schema and the requested format list. Persist source as an immutable draft, not a validated model.
3. Execute only when a generation tool call has authorized it, inside a fresh disposable, unprivileged sandbox with no network, no secrets, read-only input mounts, a dedicated output directory, and hard CPU/memory/disk/process/time limits. No host filesystem mounts. Reject paths outside the output directory, symlinks, unexpected output types and oversized artifacts. Static code inspection is defense in depth, not a substitute for isolation.
4. Compile/export and check expected artifacts: nonempty geometry, finite positive dimensions, valid solid where appropriate, mesh integrity, stated units and requested dimensional constraints. Render a preview of the actual built geometry.
5. Return source and successfully generated formats with measured validation results. If a file fails, mark it failed and explain why. Preserve previous versions. A passing validation does not establish mechanical strength, printability in every orientation, or real-world fit.
6. If compilation fails, return useful diagnostics. A corrective model call must remain within the user's requested generation work and any configured budget; do not initiate an unrelated redesign or a continuing paid loop.

For FDM-specific features (hinges, snap fits, recesses, thin walls, unsupported overhangs, stacking), start with geometric checks supported by the chosen engine and qualitative review. Physical test prints remain necessary. Add targeted checks only when justified by recurring projects, not an entire slicer or simulation subsystem.

## 7. Cost and reliability

Rates are configuration, not hardcoded in tool logic. Initial standard global Opus 5.6 rates as of December 24, 2026 (USD per million tokens): input 4.00, output 20.00, 5-minute cache writes 5.00, 1-hour cache writes 8.00, cache reads 0.20. Use the provider's actual usage fields; cached input is not also counted as uncached input. Output usage includes billed reasoning. Separate CAD compute, storage and any other provider charges from Claude token charges.

Example: 25,000 uncached input + 10,000 output = $0.30 in Claude tokens. The next turn may cost more as context grows; it is not a flat per-message fee.

Do not impose fixed review/generation/session dollar caps, arbitrary context or
output-token caps below the model's capabilities, fixed illustration counts, or
automatic session retention deadlines. Let the user choose optional budgets and
retention settings. Keep stored sessions until the user deletes them or enables a
retention policy. Provider context, output, rate, and request limits still apply;
document their actual values for the selected model and deployment.

The M0 implementation currently bounds downloads to 25 MiB per file, 50 MiB and
five files per batch, and 15 seconds per download. These are implementation
resource bounds, not Anthropic or ChatGPT maximums and not proposed feature caps
for the production bridge. Review them against measured file sizes and deployment
capacity before carrying them into later phases.

Before a paid request, estimate usage against the actual selected model and exact
request content where supported. Return actual usage and estimated charges after
the call. If the user configures a budget, reserve for estimated input, maximum
output and possible cache writes, then reconcile against reported usage. If the
requested work exceeds that chosen budget, explain the estimate before issuing
the paid call; do not silently lower output quality. In uncertain billing cases,
preserve request status and avoid retrying a possibly completed paid call.

Use transactional spend reservations only when enforcing a configured budget so
concurrent calls respect the user's choice. Optional daily or provider-side spend
controls are user settings, not mandatory defaults. Report estimates as estimates
rather than guaranteeing an exact invoice. Prompt caching can follow the text MVP;
preserve stable prompt prefixes and record actual cache reads/writes. Never rely
on cache hits when enforcing a user-chosen cap.

Handle rate limits, invalid files, expired references, context limits, timeouts, provider errors and failed builds with stable error codes, useful messages and recovery instructions. Retry only clearly unaccepted transient requests, with bounded backoff. Persist request IDs and result status; if an upstream result is ambiguous, return a recoverable unknown-status error instead of issuing a second paid call. Do not treat a timed-out generation as success.

## 8. Authentication, retention and deployment

- **Requested M1 design, not live runtime:** implement the per-user connection and credential flow in [Authentication and user keys](AUTH-AND-USER-KEYS.md). ChatGPT supports OAuth 2.1 for this connection and cannot present a custom API key. Use an established identity provider and supported OAuth libraries. OAuth protects the MCP service; the user's separately stored Anthropic key authenticates downstream provider calls.
- Require authentication for protected MCP operations and user files. Keep the OAuth discovery/bootstrap metadata publicly reachable as the protocol requires; do not block the discovery needed to begin sign-in. The separate M0 probe continues to support persistent anonymous file inspection through `PROBE_PUBLIC_MODE=true`, with bearer authentication for SDK/local testing. M0 makes no paid API calls and stores no user artifacts.
- During initial authorization, direct the signed-in user to the HTTPS key-setup page and require a validated stored Anthropic Developer API key before completing the Claude connection; do not request an Admin API key. Validate a candidate through Anthropic's Models API without generating model output. This checks current authentication/access, not available credit or future inference success. Returning users reuse their saved credential; do not request the key in chat, OAuth query parameters, or MCP tool arguments.
- Support workspace-scoped and organization-scoped Developer API keys. If the supplied key requires a workspace, collect and store that context with the owner's credential and include `anthropic-workspace-id` on provider requests. Validate the selected context during setup; do not impose a separate one-workspace-only restriction.
- Validate token audience, issuer, expiry and scopes; validate Origin when present per the negotiated transport spec. Enforce ownership on sessions, artifacts and jobs, including every download.
- Derive the credential owner from the verified OAuth identity, never a caller-supplied user ID. Encrypt user keys with separately protected key material or use a managed secret store. Look up the authenticated owner's credential and pass it explicitly to the Anthropic client for each request. Never fall back to a deployment-wide provider key or share a mutable provider client across users.
- Provide credential replace/delete controls. Validate a replacement before atomically replacing the saved credential. Deletion stops future Claude calls; a later provider rejection returns a key-repair instruction without exposing secrets or misreporting the bridge OAuth token as invalid. Honor and report provider-imposed expiration or revocation, but do not add an arbitrary application key-expiration deadline. Disconnecting ChatGPT and deleting a stored key are separate actions unless a reliable, deliberately implemented lifecycle signal connects them.
- Keep infrastructure secrets in protected server configuration and give the CAD worker no provider credentials. Never expose provider keys to ChatGPT, browser storage, prompts, tool results, URLs, logs/traces, repository files, or public blobs. Exclude credential-form bodies and provider authorization headers from request/error logging.
- Use expiring scoped download grants; links are bearer credentials and should not be logged. Disable access on deletion, handle outstanding grants, and clean up stored blobs and provider files as applicable.
- Do not automatically send full ChatGPT chat history; only explicit tool input and session history go to Anthropic. Inform users that uploaded review material is transmitted to the provider. Respect the provider's retention policy; local deletion cannot promise deletion of provider logs.
- Keep logs to request IDs, latency, model, usage and error categories by default. Delete transcripts and their artifacts when the user requests deletion. Add automatic retention cleanup only if the user configures a policy, and explain what that policy removes.
- Proposed infrastructure env names: `CLAUDE_MODEL`, `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN`, `AUTH_ISSUER`, `AUTH_AUDIENCE`, `CAD_WORKER_URL`, `CAD_WORKER_TOKEN`, the chosen key-management configuration, and optional budget/retention settings. Users' Anthropic keys belong in owner-scoped secret storage, not per-user deployment environment variables or a shared `ANTHROPIC_API_KEY`. Include placeholders only in `.env.example`. Worker service authentication is distinct from end-user authentication.

## 9. Example call sequences

These are proposed tool arguments, not executable integration examples.

### Discuss a design without generating a model

```json
{
  "request_id": "review-001",
  "topic": "Dominion organizer",
  "intent": "review",
  "message": "Independently review the attached organizer source and renders against these constraints: sleeved cards, stackable exterior, recessed hinges and clasps, support-free FDM. Prioritize structural and usability issues. Illustrate any important findings.",
  "effort": "high"
}
```

ChatGPT attaches authorized files using the file input mechanism. Claude returns a session ID, review findings, any illustrations and usage. ChatGPT then sends:

```json
{
  "request_id": "review-002",
  "session_id": "example-session",
  "message": "Would increasing the hinge pin retention compromise disassembly? Compare your suggestion with the existing geometry. Do not generate a new model.",
  "intent": "review"
}
```

A revised design produced by ChatGPT can be attached on a later call. Claude should compare it with prior evidence and identify remaining issues.

### Request a new or revised artifact

```json
{
  "request_id": "generation-001",
  "session_id": "example-session",
  "mode": "revise",
  "artifact_ids": ["example-source-id"],
  "message": "Implement the agreed recessed hinge changes. Preserve internal dimensions, card labels and stacking features. Export the revised source, STL and STEP.",
  "formats": ["source", "stl", "step"]
}
```

For a new model, use mode create, omit the session ID if starting from scratch, and supply complete constraints and requested formats. The same session can then be used for a review. ChatGPT should never call generation solely because Claude proposed a change.

## 10. Milestones and acceptance criteria

### M0 — Compatibility and skeleton

M0 is split into the **file-transfer probe** described in [M0-FILE-TRANSFER.md](M0-FILE-TRANSFER.md), and subsequent production-authentication/provider validation. The probe makes no Claude API calls and holds no user artifacts. Its explicitly enabled anonymous mode (`PROBE_PUBLIC_MODE=true`) is persistent and accepts ordinary files without special markers; it does not implement or satisfy the production OAuth requirements in section 8. An Anthropic key in the environment neither disables the probe nor activates provider calls. A static bearer token is for SDK/local testing, since ChatGPT does not accept custom API keys. Native ChatGPT results must come from an installed plugin, not a direct SDK request. See [COMPATIBILITY.md](COMPATIBILITY.md) for completed checks and remaining gates.

The file-transfer objective passed on December 28, 2026: ten executed checks
through the installed ChatGPT plugin verified fresh text/STL/source/PNG inputs,
file arrays, generated files up to 20 MiB, a visible returned image, and an edited
STL sent back with matching bytes. Returned STL retrieval used a resource link
and executor HTTPS download; automatic attachment import is untested. C01's
manual user-uploaded text control was not run. These results support proceeding
to Claude collaboration implementation without assuming provider integration is
already present.

- [x] Initialize strict TypeScript, typecheck/test/build scripts, minimal MCP endpoint and configuration.
- [x] Invoke the harmless `ping` tool from the installed ChatGPT plugin using the configured persistent public mode.
- [x] Verify remote custom-plugin invocation, generated file inputs and batches, returned inline images, resource-link downloads, and an STL edit-and-return roundtrip on the ChatGPT web Work surface; record the exact transfer paths.
- [ ] Validate authenticated paid tool calls and provider/client timeout behavior when implementing Claude integration. Manual user-uploaded controls and other ChatGPT surfaces remain separately untested.
- [ ] Validate Opus 5.6 model ID, effort options, provider usage fields and actual pricing with a tiny live API call.
- [x] Document tested transfer paths and untested behavior in the compatibility report; continue updating it as the implementation expands.

### M1 — Text collaboration

- [ ] Implement ask_claude, get_session, delete_session, durable history, authentication, limits and cost accounting.
- [ ] Implement OAuth connection and the signed-in key-setup page; an initial Claude connection requires a validated stored key, while a returning user can reuse theirs. OAuth discovery remains accessible before sign-in.
- [ ] User A's requests use A's credential and user B's use B's, including concurrent calls; caller-controlled IDs cannot select another user's key, sessions, or artifacts.
- [ ] Workspace-scoped keys work directly; organization-scoped keys use the saved, validated workspace header when required. Invalid workspace context produces an actionable setup error.
- [ ] Keys and owner associations survive a server restart. Missing credentials never fall back to a shared environment key.
- [ ] Valid replacement switches subsequent requests to the new key; invalid replacement preserves the old one. Deletion stops future Claude calls without silently deleting discussion data.
- [ ] Logs, traces, errors, and tool results contain no provider credentials. Provider key/model/credit errors are distinguished from MCP OAuth failures.
- [ ] Two follow-up requests in the same session retain a detail from the first turn after a server restart.
- [ ] Independent-review prompt yields specific criticism and states uncertainty.
- [ ] Separate sessions are isolated; duplicate request IDs do not repeat paid calls; an explicitly configured budget is enforced without imposing one when omitted.
- [ ] Mock provider tests run without paid API credentials; one opt-in live end-to-end smoke test.

### M2 — File and illustrated review

- [ ] Implement private artifact storage, file input extension, get_artifact, text/image conversion and CAD evidence preparation.
- [ ] Review a sample game organizer using source, rendered views and measurements; return prioritized textual feedback and at least one useful illustration when requested and supported.
- [ ] Verify ChatGPT can display or retrieve illustrations and reuse a referenced file on a follow-up.
- [ ] Verify review never invokes CAD authoring/export; original artifact hash remains unchanged.
- [ ] Cover expired links, unsupported files, malicious filenames/URLs, malformed meshes, size limits, missing units and partial evidence.

### M3 — Explicit CAD generation and revision

- [ ] Add the isolated CadQuery worker and generate_artifact; return parametric source, requested STL/STEP, previews and validation results.
- [ ] Generate a simple organizer from requirements; revise a dimension in the same discussion and verify both versions remain available.
- [ ] Test a valid model, broken source, timeout, memory limit, attempts to read secrets/network/host filesystem, and a failed export.
- [ ] Verify user opt-in, user-configured budgets across repair calls, no hidden CAD generation in review mode and correct partial-failure reporting.
- [ ] Download and open the artifacts independently; compare dimensions and basic validity with the request.

### M4 — Polish based on actual use

- [ ] Optimize prompt caching and large-file handling using measured costs.
- [ ] Improve illustrations, CAD measurements and client compatibility where needed.
- [ ] Add optional job/status handling only if observed timeouts justify it.
- [ ] Consider a 3D viewer, more formats or reusable ChatGPT collaboration skill only after the basic workflow works.

Each milestone should be a small, reviewable PR with passing automated tests. Do not start the next milestone until the preceding acceptance criteria pass or documented blockers are accepted. Update README with real installation steps only once they have been tested.

## 11. Open decisions

- Select the established identity provider and encrypted credential/secret-store implementation for the OAuth onboarding design; verify the complete native connection flow on the intended ChatGPT surfaces.
- Verify the exact artifact handoff and download behavior, especially for models ChatGPT created in its own execution environment.
- Choose the managed PostgreSQL provider and isolated CAD worker hosting after testing cost and runtime constraints. Vercel is the proposed API host, not a requirement.
- CadQuery is the initial proposed generation engine; confirm compatibility with the user's existing CAD sources. Read-only support and editable revision support are separate capabilities.
- Use measured roundtrip costs to explain optional budget, effort and retention settings. Do not invent mandatory defaults or assume all reviews need high effort.

## References

- [Claude Messages API and conversation history](https://platform.claude.com/docs/en/build-with-claude/working-with-messages)
- [Claude Opus 5.6 capabilities](https://platform.claude.com/docs/en/models/opus-5-6/overview)
- [Claude token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting)
- [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [OpenAI plugin reference and file parameters](https://developers.openai.com/plugins/reference)
- [OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth)
- [MCP tool schemas](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- [MCP Streamable HTTP](https://modelcontextprotocol.org/specification/2026-07-28/basic/transports/streamable-http)
- [Vercel function limits](https://vercel.com/docs/functions/limitations)
- [Vercel Blob](https://vercel.com/docs/vercel-blob)
- [CadQuery documentation](https://cadquery.readthedocs.io/en/latest/)
