# M0: File-transfer compatibility probe

**Status:** Generated-file objective verified in the installed ChatGPT plugin on December 28, 2026. Ten applicable native checks passed; the manual-uploaded text control was not run. Detailed outcomes belong in [COMPATIBILITY.md](COMPATIBILITY.md).

## Objective and scope

Test generated files, returned images/models, and reuse of actual bytes; report server and ChatGPT results separately.

This phase uses synthetic fixtures for repeatable tests and accepts ordinary
unmarked files for inspection. It does not call Anthropic, provision a
database, retain uploaded files, or implement CAD authoring. An Express server
exposes stateless Streamable HTTP at `/mcp`, locally and on Vercel. A binary cube
fixture exercises file transport without requiring a CAD engine.

## Probe tools

| Tool | Purpose |
| --- | --- |
| `ping` | Return server identity and configured limits; establish connectivity. |
| `inspect_file` | Download one authorized file and return independently measured byte count and SHA-256. |
| `inspect_files` | Exercise the same inspection path with a bounded file array. |
| `return_test_file` | Return a built-in synthetic fixture, metadata, HTTPS link, and applicable MCP content. |

Inspection never executes or retains contents, or echoes contents/tokens/signed URLs.
Bearer authentication is required by default and fails closed. Keep its token in
environment configuration. ChatGPT does not support custom API-key authentication;
production OAuth remains an M1 gate. For M0, `PROBE_PUBLIC_MODE=true` enables
persistent anonymous mode. Connect this mode using authentication **None**.
It remains enabled until the operator changes the configuration and redeploys;
there is no expiration date, renewal step, or seven-day maximum. It accepts ordinary
files and has no Anthropic calls, database, or content-echo feature. Configuring an
Anthropic key does not disable the probe or cause it to make provider calls.
Built-in fixtures contain `CLAUDE_MCP_PROBE_V1`; inspection reports whether it is
present within the first 1,024 bytes, but does not require it or alter file bytes.
Retain URL restrictions and byte/time bounds in both modes. These bound individual
downloads; they do not limit the lifetime of the server. The root response and
`ping` expose `public_mode` so the configured access mode is visible.
Production authentication is neither implemented nor validated by M0.

## Documented protocol contract

OpenAI documents `_meta["openai/fileParams"]` for top-level tool inputs containing
a file object or array. Every object must declare these four string properties:

```json
{
  "type": "object",
  "properties": {
    "download_url": { "type": "string" },
    "file_id": { "type": "string" },
    "mime_type": { "type": "string" },
    "file_name": { "type": "string" }
  },
  "required": ["download_url", "file_id"],
  "additionalProperties": false
}
```

For `inspect_file`, advertise `["file"]`; for `inspect_files`, advertise
`["files"]` and put this object in the array's `items`. The two optional fields
must be declared but must not be required. Require the top-level input separately.
Do not fabricate file IDs, temporary URLs, or host metadata. A `sandbox:` path is
not an HTTPS address the remote server can download.

Return standard MCP `resource_link`, text, `structuredContent`, and small `image`
blocks with a matching output schema. Links alone do not establish attachment reuse.
Documentation alone does not settle generated-file eligibility. The installed
plugin tests on December 28 verified fresh executor-file inputs on the ChatGPT
web Work surface. ChatGPT exposed each file input as an absolute local path and
handled the handoff; no caller-created file ID or download URL was needed.

The distinction is between the server schema and the tool interface ChatGPT
exposed in this session. The server advertises the file object above with
`openai/fileParams`. ChatGPT exposed `inspect_file.file` as a string containing
an absolute executor path, and `inspect_files.files` as an array of those paths.
The assistant supplied existing local files through those arguments; the host
handled their transfer, and the server measured the downloaded bytes. A local
path was never passed as `download_url`. Preserve the documented server schema
for the future Claude bridge, and verify this host adaptation on other surfaces
before assuming they use the same tool interface.

## Stages and gates

- [x] **A — Implement:** strict TypeScript, schema validation, bounded downloads,
  synthetic fixtures, default authentication, persistent public mode, and test scripts.
- [x] **B — Verify server:** run unit and SDK integration tests locally. Review
  URL restrictions, timeouts, streaming byte limits, error redaction, and auth.
- [x] **C — Deploy:** deploy the tested revision to Vercel and repeat SDK tests
  against its HTTPS endpoint. Record the commit and deployment identifiers.
- [x] **D — Connect ChatGPT:** the user installed the custom plugin, and its
  discovered tools were invoked successfully in this ChatGPT web Work session.
- [x] **E — Native client tests:** ten applicable checks passed, including fresh
  generated files, batches, returned image visibility, and the STL roundtrip.
  C01 remains NOT RUN because no manually uploaded text control was supplied;
  automatic returned-file attachment import remains untested.
- [x] **F — Report:** commit nonsecret evidence and an explicit supported/blocked/
  untested conclusion. Do not mark M0's native file-transfer objective complete
  based only on B or C.

Connection: Plugins → plus → Add custom MCP server, subject to account/workspace
policy. Configure endpoint and authentication, review tools, install, and select
in a new chat. Deploy and refresh after schema/auth changes. Deployment does not
install a plugin. If browser security prevents registration, record native tests
as BLOCKED pending the user's connection; do not attempt to bypass that restriction.

## Test matrix

Tests begin **NOT RUN**; record evidence for **PASS**, **FAIL**, or **BLOCKED**.
A connection blocker does not establish a product file-transfer limitation.

| ID | Layer | Test and passing evidence |
| --- | --- | --- |
| S01 | Local/SDK | Initialize, list tools, and call `ping`; advertised schemas and results validate. |
| S02 | Local/SDK | Inspect text, binary STL, PNG, and batch fixtures; measured size/hash match original bytes. |
| S03 | Local/SDK | Default mode denies missing/wrong token; enabled public mode remains available as time advances and accepts unmarked files; malformed inputs rejected. |
| S04 | Local/SDK | Unsafe URLs/redirects, oversized streamed bodies, and expired/failed downloads produce bounded, redacted errors. |
| S05 | Local/SDK | Returned fixture links download to matching bytes; inline PNG decodes; results conform to schema. |
| S06 | Deployed/SDK | Repeat connectivity and transfer checks against the deployed HTTPS endpoint. |
| C00 | Native ChatGPT | Installed plugin calls `ping`; record actual surface and confirmation behavior. |
| C01 | Native ChatGPT | User-uploaded text reaches `inspect_file` through host-populated file params; hash matches. |
| C02 | Native ChatGPT | Newly generated text reaches `inspect_file` without manual upload or alternative staging; hash matches. |
| C03 | Native ChatGPT | Newly generated binary STL follows the same native path; hash and size match. |
| C04 | Native ChatGPT | Generated source, STL, and PNG reach `inspect_files` together; each hash matches. |
| C05 | Native ChatGPT | Synthetic 1, 5, and 20 MiB files transfer intact within configured bounds; record each size separately. |
| C06 | Native ChatGPT | Returned PNG is visually accessible and its distinct marker is correctly described. |
| C07 | Native ChatGPT | Returned STL is fetched into the executor and independently inspected; link display alone is insufficient. |
| C08 | Native ChatGPT | Executor modifies returned STL, computes its new hash, and sends those bytes via native file params. |

SDK success does not establish ChatGPT support; uploaded files do not establish
generated-file support. Library staging, base64, shared storage, and manual
download/re-upload are separate paths and never count as C02/C03 passes.

## Copy/paste native evaluation prompts

Run in a chat with the probe enabled, using discovered schemas and fixture names.
No marker needs to be added to generated or uploaded files. The built-in fixtures'
diagnostic marker helps identify those fixtures but is not an input requirement.
Use a unique test identifier in generated text to make its byte receipt easy to
distinguish from earlier runs.

**Connectivity (C00)**

> Use this probe's ping tool. Report the server identity and limits returned by
> the tool, and whether an approval prompt appeared.

**Uploaded control (C01)** — first attach a synthetic text fixture manually.

> Send the attached file to inspect_file using its native file input. Compare the
> returned size and SHA-256 with the fixture manifest. Do not substitute pasted
> contents, base64, or a guessed URL. If file input is unavailable, report that.

**Generated text (C02)**

> Create a new UTF-8 file in your execution environment containing a unique test
> identifier and several lines. Compute its size and SHA-256. Send that
> exact generated file to inspect_file using native file params, without asking
> me to download/upload it or staging it elsewhere. Compare independent hashes.
> If you cannot supply the native file input, stop and explain the observed blocker.

**Generated binary and batch (C03/C04)**

> Generate a small valid binary STL cube, editable source, and a PNG preview in
> your executor. Do not add a special probe marker. Record size/hash. Send the STL
> through inspect_file, then all three files through inspect_files using native
> file params. Compare hashes. Do not replace the native transfer with base64,
> pasted source, manually constructed file IDs, or public hosting.

**Larger inputs (C05)** — only after C03 passes.

> Repeat native transfer with synthetic binary files of exactly 1, 5, and 20 MiB,
> without special probe markers. Record which sizes succeed and the actual
> transfer bounds reported by the server.

**Returned image and model (C06/C07)**

> Ask return_test_file for its PNG and binary STL fixtures. Describe the PNG from
> the returned image. Fetch the STL's actual bytes into your execution environment,
> compute its size and hash, and inspect its triangle count and dimensions. Record
> whether this used a native attachment, resource link, or ordinary HTTPS download.

**Roundtrip (C08)** — only after C03 and C07 pass.

> Modify a copy of the returned STL to change one dimension.
> Compute the modified file's size and SHA-256 and send it through inspect_file
> using native file params. Verify that its independently measured hash matches
> and differs from the original. Report the actual path used at each stage.

## Evidence and decisions

Nonsecret evidence example:
```json
{
  "test_id": "C03",
  "status": "NOT RUN",
  "observed_at": null,
  "surface": null,
  "deployment_id": null,
  "commit": null,
  "invocation_path": null,
  "argument_fields": [],
  "expected_bytes": null,
  "received_bytes": null,
  "expected_sha256": null,
  "received_sha256": null,
  "limitation": "Requires installed probe and actual native invocation."
}
```

Exclude tokens, signed URLs, user file IDs, private content, and raw HTTP logs.
Claim native transfer only for the tested surface/file category. If blocked,
preserve the runnable probe and exact next step; the core question remains open.

## Sources

- [OpenAI file inputs and tool metadata](https://developers.openai.com/plugins/reference)
- [OpenAI connection and testing workflow](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [OpenAI authentication requirements](https://developers.openai.com/plugins/build/auth)
- [OpenAI custom MCP availability and permissions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [MCP tool result content types](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)

