# Claude MCP

A lightweight Model Context Protocol (MCP) server that lets ChatGPT collaborate with Claude through the Anthropic API. Use Claude as an independent reviewer, a discussion partner, or a delegated creator without manually copying prompts and responses between applications.

**Status:** Planning / pre-implementation. The tools and workflows below describe the intended behavior, not currently available functionality.

## Goals

- Start a focused discussion with Claude and continue it across multiple ChatGPT tool calls.
- Request an independent critique of an idea, code, document, image, or CAD model.
- Exchange source files, images, and generated artifacts, not just text descriptions.
- Return actionable written feedback and useful illustrations without automatically regenerating an artifact.
- Explicitly request an alternative design, revised model, or entirely new model when needed.
- Make Claude's API usage and estimated costs visible and bounded.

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

Proposed defaults: $1 maximum estimated exposure per review, $3 per generation request, $5 total per session; no autonomous review loops. Return token usage and estimated charges after each call. Generation is opt-in; a request for feedback alone is not permission to generate revised models.

Uploaded content is sent to Anthropic as needed for the task. Keep API keys server-side, authenticate every request, and keep artifacts private.

## Implementation

See [Implementation plan](docs/IMPLEMENTATION.md) for the technical contracts, file exchange, execution boundaries, budget handling, test plan, and milestones.

The first milestone is a working text-only multi-turn discussion inside ChatGPT. Multimodal review and actual CAD generation follow in small increments. ChatGPT account/surface support and file round-tripping must be verified before promising seamless integration.

## References

- [Claude Messages API](https://platform.claude.com/docs/en/build-with-claude/working-with-messages)
- [Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview)
- [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [OpenAI plugin reference](https://developers.openai.com/plugins/reference)
- [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
