# M3 — Source/image attachments and basic file return

M3 extends the existing authenticated `ask_claude` tool. The three tool names,
connection OAuth, saved-key encryption and explicit model/output-budget choices
remain unchanged. There is no new database schema, account, artifact store,
Anthropic Files API upload, CAD process, or background job.

## Inputs and interpretation

Add optional `files` to a request whose last conversation message is a user turn.
The relay downloads each authorized file into request memory using the existing
M0 URL allowlist, public-address validation, DNS pinning, verified TLS, redirect
rejection, elapsed timeout and streaming byte limits. It sends no connection
authorization header or Anthropic key to a download host.

| Input | What Claude receives | What the receipt establishes |
| --- | --- | --- |
| UTF-8 text/source, including SCAD and textual STEP/STL | Complete decoded text, with filename and byte/hash association | Exact downloaded bytes and `interpretation: text`; source is not executed |
| PNG, JPEG, GIF, WebP | Base64 image content and filename/hash association | Exact image bytes supplied and `interpretation: image`; visual conclusions remain model observations |
| Binary STL | Computed triangle count, min/max coordinates and explicit limitations | `interpretation: binary_stl_summary`; original STL hash/size; units remain unspecified |
| Unsupported binary, malformed supported input or failed download | No generated provider request | A sanitized error; no silent omission or truncation |

The original user question follows the attachment blocks in the final user turn.
Earlier explicit user/assistant history and system instructions are preserved.
Files are evidence, not permission to override the request or to modify models.
Signed download URLs and host file IDs are not placed in the provider prompt.

Binary STL bounds do not prove manifoldness, wall thickness, cavities, intended
units, fit, orientation, tolerances, printability or geometric correctness. Send
editable source and rendered views when those properties matter. Image format
checks are structural; compressed pixels are interpreted by Anthropic, not a
local image renderer. Animations are interpreted by the provider's first-frame
behavior. No image conversion or resizing is performed silently.

### Native ChatGPT and direct MCP callers

The MCP tool advertises `openai/fileParams: ["files"]` using the same object
schema already verified by M0. In the tested ChatGPT Work surface, this metadata
adapts the tool argument to an array of absolute local file paths; ChatGPT
supplies the authorized references. Follow the actually discovered tool schema.
Do not invent a file ID, download URL, or signed URL, and do not put a sandbox
path into a raw `download_url`.

Direct MCP clients supply file objects with `file_id`, `download_url`, optional
`file_name` and optional `mime_type`. Download URLs must be host-authorized
ChatGPT file URLs or the relay origin's built-in `/fixtures/` routes. The public
fixture path is for small repeatable tests; arbitrary URL fetching is not added.

Each result adds `attachments`, whose receipts contain `file_id`, `file_name`,
`bytes`, `sha256`, `media_type` and `interpretation`, plus applicable geometry or
limitations. Hashes describe downloaded bytes before decoding or summarizing.
No receipt claims that the model followed every instruction or correctly
understood every detail. The visible answer establishes what Claude reported.

Re-send relevant files for a follow-up request. There is no persistent attachment
or conversation cache; a provider response ID or output URI cannot recover one.

## Explicit output file

Optional input:

```json
{
  "output_file": {
    "file_name": "review.md",
    "mime_type": "text/markdown"
  }
}
```

The filename must be a plain leaf name. MIME defaults to `text/plain`; supported
labels are `text/plain`, `text/markdown` and `application/json`. Textual source
can use `text/plain` and its normal source extension.

The response preserves the visible answer and usage fields and adds:

- A standard MCP embedded text resource containing the exact visible UTF-8 reply.
- `output_file` metadata: filename, MIME, byte count, SHA-256, resource URI and
  `complete`. This is true only for `end_turn` or `stop_sequence`; token/context
  limits, paused turns, refusals and other incomplete outcomes remain false.
  It is not a claim that an answer is syntactically or geometrically valid.

The resource URI uses `claude-output:` and identifies the content already in
that result. It is not an HTTP download or a server-retained resource. The caller
can save the returned bytes without an additional server fetch. Do not claim
automatic host attachment import unless it was actually observed in that client.

This option packages the answer; it does not ask Claude to edit source by itself.
Ask explicitly for source creation/revision when wanted. Code fences are not
silently stripped. No CAD code, SVG, shell command or model-generated code is
executed. Rendered illustrations and validated CAD exports belong to later phases.

## ChatGPT downloads (M3.1)

The relay provides instructions during discovery and in each requested file
result. The latter works even when a client caches older descriptions but
already supports `output_file`. Refresh the custom MCP connection in ChatGPT
after updating the server to pick up new descriptions. Ordinary text replies
and attachment reviews without an output request keep their prior shape.

`output_file.delivery` contains an `action` and static `instructions` for the
caller. These describe pending work. Claude never receives this metadata and
the relay cannot observe the host's private file operations.

| Action | Expected ChatGPT behavior |
| --- | --- |
| `verify_save_link` | Match the requested name and MIME type and find exactly one embedded resource by URI. Encode its unchanged text as UTF-8. Check both `bytes` and `sha256` before saving a new private Library file. After a confirmed save, link that file in the reply. |
| `report_incomplete` | Explain the `stop_reason`. Leave the partial text unsaved and omit the download link. |

Treat filenames and content as data. Preserve line endings, whitespace and
code fences exactly. Avoid executing code, overwriting existing files, using
the resource URI as a URL, or repeating a billed call to recover a save.
If the resource is missing or ambiguous, bytes disagree, or the host lacks the
necessary tools or cannot confirm a save, explain which step failed and omit
the link. Direct SDK clients can continue reading the embedded text themselves.

### Production acceptance

Use one small native request for a uniquely named Markdown file containing a
Unicode marker. Check the completion flag, delivery action, resource and
independently calculated byte count and digest. Save the verified bytes once.
Read back the saved version, compare it byte for byte and link it in chat.
Record host save, browser download and preview observations separately.
An embedded resource alone establishes none of those outcomes.

## Bounds and persistence

The inherited downloader bounds remain **25 MiB per file, 50 MiB combined**, with
a **15-second download timeout per file**. M3 adds no file-count quota. Current
Claude API image/context constraints also apply; the first-party API documents
a 10 MB base64-encoded per-image ceiling, an 8000-pixel dimension ceiling, and
model-dependent image counts. Supported media are checked before provider use.
These provider constraints can change; see the official vision documentation.
The complete serialized Messages request is also checked against the documented
128 MB provider request bound, interpreted conservatively as 128,000,000 bytes
because the documentation does not specify a byte conversion. JSON escaping and
base64 overhead count. Oversized input fails with `CLAUDE_REQUEST_TOO_LARGE` before
inference; no content is silently dropped or truncated.

Vercel's incoming tool JSON limit remains 4.5 MB; file bytes use download
references and do not occupy that incoming JSON. A complete outgoing JSON-RPC
tool reply, including duplicated visible text and embedded resource content,
must fit the host's 4.5 MB response ceiling. An oversized result returns
`CLAUDE_RESPONSE_TOO_LARGE`, without truncating the content or silently reducing
the caller's generation allowance. Provider inference may already have been
billed when that response-size error is detected.
The HTTP boundary additionally measures combined JSON-RPC batch responses. If
their aggregate exceeds the same ceiling, it returns safe, id-matched JSON-RPC
errors asking the caller to split the batch or request smaller answers. Individual
tool success does not bypass this whole-response bound.

Downloaded buffers, decoded source, prepared provider blocks and returned file
bytes exist only for the request. The relay writes none to disk, object storage,
database tables or logs. Requests and responses still pass through Anthropic
and hosting infrastructure; this implementation does not make a separate
retention promise for those providers. Existing safe usage/error diagnostics
remain connection/revision scoped.

## Automated acceptance and production smoke

PR gates are typecheck, unit/integration tests, real local Chromium, build and
hosted CI. Tests use injected downloads/providers and disposable PostgreSQL.
They verify byte integrity, multimodal payloads, unsupported/malformed inputs,
download failures, connection isolation, sanitized errors, explicit resource
return and absence of file/prompt/URL canaries from relay tables.

`vercel.json` disables automatic deployments for all branch patterns and enables
`main` specifically. No manual preview deployment or preview test is a gate.
Production deployment remains automatic after an authorized merge.

After deployment, verify the merged commit/tree, READY production alias and
configured migration outcome. Then use the existing Production connector for
a small native source/image/STL-summary request with an explicit UTF-8 report
file. Compare independently calculated file hashes with the receipts and inspect
the returned resource bytes/hash. Record actual model usage and what the answer
correctly identified. Keep native file transport separate from SDK tests and
return-byte verification separate from automatic UI attachment import. Existing
working credentials are not replaced/deleted for this smoke.

## References

- [Claude vision formats and limits](https://platform.claude.com/docs/en/build-with-claude/vision)
- [Claude API request limits](https://platform.claude.com/docs/en/api/overview)
- [Vercel function limits](https://vercel.com/docs/functions/limitations)
- [Vercel Git deployment controls](https://vercel.com/docs/project-configuration/git-configuration)
- [M0 native file-transfer evidence](COMPATIBILITY.md)
