# Claude MCP

A small MCP server that lets ChatGPT collaborate with Claude through the
Anthropic API. **Connect with an API key.** The server encrypts the key for
one connection and returns separate OAuth tokens to ChatGPT. Foreground
calls keep prompts, answers and files in request memory. An explicitly
requested [background job](docs/M21-INFRASTRUCTURE.md) stores encrypted
input and results temporarily so you can retrieve them later.

The production relay is available at
[claude-mcp-plum.vercel.app/claude/mcp](https://claude-mcp-plum.vercel.app/claude/mcp)
using OAuth. PRs use automated tests and CI; manual verification happens in
production after merge. Automatic Git deployments are enabled only for `main`.

See the [M2.1 diagnostics and acceptance guide](docs/M2.1-DIAGNOSTICS.md)
for timing, test isolation, and what each status field establishes.
The [M2 report](docs/M2-VERIFICATION.md) is a dated record of the earlier
deployment. The [roadmap](docs/IMPLEMENTATION.md) describes later work.

The production M0 file-transfer probe remains independent at
[claude-mcp-plum.vercel.app/mcp](https://claude-mcp-plum.vercel.app/mcp).
Its earlier native file tests are recorded in [COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Connection flow

1. Add your deployment's `/claude/mcp` URL as a native Streamable HTTP MCP and
   choose **OAuth / Authenticate**.
2. On the connection page, review the requesting application and callback
   destination. Enter an Anthropic Developer API key and an optional workspace ID.
3. Select **Validate key and connect**. The backend checks Anthropic's Models API
   and stores the key encrypted. Setup does not request a generated Claude answer.
4. The browser returns to ChatGPT. Subsequent requests use OAuth tokens bound to
   this connection; ChatGPT never receives the Anthropic key through a tool.

There is one setup page. No registration, password, email verification, or
password recovery is involved. OAuth remains the protocol for native ChatGPT
connections. Authorization codes and access tokens have normal protocol
lifetimes. The default maintenance policy reports idle connections without
deleting them.

A fresh OAuth authorization creates a distinct connection. Existing grants
refresh without requiring key entry. The browser that completed setup can open
`/connection` to see masked status, replace the key, or delete the connection.
The management browser session lasts 24 hours; expiration does not expire the
ChatGPT connection. If that browser session is lost, reconnect and enter the key
again. Do not assume removing an MCP inside ChatGPT deletes its server-side key.

**Preview safety:** the existing preview hostname was reported as Dangerous by
Chrome. Do not bypass the warning or submit an Anthropic key there while it
remains flagged. Metadata and synthetic tests do not clear browser reputation.

## Endpoints

| Endpoint | Access | Purpose |
| --- | --- | --- |
| `/mcp` | Public when `PROBE_PUBLIC_MODE=true`, otherwise configured bearer token | Existing file-transfer probe; never calls Claude |
| `/claude/mcp` | Connection OAuth bearer token | Claude status, model metadata, text and file-informed collaboration |
| `/connect` | Browser-bound pending authorization | API-key enrollment and explicit connection approval |
| `/connection` | Connection-management browser session | Masked status, validated key replacement, and deletion |
| `/api/maintenance` | Scheduled GET with dedicated cron bearer secret | Report dormant connections, purge expired jobs and recover eligible work |
| `/api/auth/oauth2/*` | Standard OAuth endpoints | Public-client registration, authorize, token, revoke |

Public probe mode does not make the Claude relay public. Missing or invalid relay
configuration leaves `/mcp` available and makes `/claude/mcp` return a safe setup
error. Root/health metadata reports configuration, not a live database or Claude
inference check.

## Claude tools

| Tool | Input | Result |
| --- | --- | --- |
| `get_connection_status` | No arguments | Masked status, OAuth and validation timestamps, capabilities, and settings link. No provider request |
| `list_claude_models` | No arguments | Available model IDs, limits, image and structured output support, cache minimums |
| `estimate_claude_request` | Same inputs as `ask_claude` except `output_file` | Count prepared input and estimate uncached, cold and warm costs without generation |
| `ask_claude` | `model`, `messages`, optional `context`, `cache`, `mode`, `revision`, `requirements`, `system`, `max_output_tokens`, `files`, `output_file` | Visible answer, stop reason, usage, cache activity, estimated cost, attachment receipts, optional review with JSON handoff and requested UTF-8 file |
| `generate_cad` | `mode`, `model`, `description`, `requirements`, `output_name`, `exports`, optional `preview`, `files`, `source`, `expected_bounds_mm`, `bore`, `targeted_revision`, `correction`, `max_output_tokens` | Editable OpenSCAD source, optional binary STL and PNG preview, measured geometry, requested bore checks, optional revision comparison or measured correction and file receipts |
| `inspect_cad` | One file in `files`, optional `format`, `expected_sha256`, `units`, `preview`, `sections`, `bore`, `output_name` | Geometry, hashes, optional bore checks, PNG views and cross-sections. No provider call |
| `check_cad_clearance` | Two binary STL `files`, named `parts`, `poses`, optional `units`, `frame`, `required_gap_mm` | Minimum gap or intersection at each supplied pose, locations in the shared frame and part hashes. No provider call |
| `check_cad_motion` | Two binary STL `files`, named `parts`, starting `transforms`, one `motion`, `units`, `frame`, optional `required_gap_mm` | Continuous clearance for a signed rotation or straight slide. Reports a conservative bound, a measured violation or incomplete coverage. No provider call |
| `check_cad_assembly` | Two or more STL `files`, named `parts`, `transforms`, `frame`, `units`, optional `motion`, `required_gap_mm` and `rules` | All pair results, including stationary pairs, explicit clearance overrides and scoped touch permissions. No provider call |
| `check_cad_print` | One or more STL `files`, named `parts`, `units`, printer and material `profile`, optional `wall_probes` and assembly inputs | Individual print checks and assembly gaps with tolerance allowances. No provider call |
| `visualize_cad_assembly` | Assembly inputs plus optional `focus`, `view`, `animation`, `surface_tolerance_mm` and `output_name` | All pair results, an annotated PNG and an optional animated GIF of the selected motion. No provider call |
| `start_relay_job` | Fresh UUID v4 `job_id`, `tool`, `arguments_json`, optional native `files` | Queue one authorized operation and retain an encrypted snapshot |
| `get_relay_job` | `job_id`, optional `include_result` | Poll or resume eligible work, retrieve saved results and files |
| `cancel_relay_job` | `job_id` | Cancel unfinished work. A dispatched inference can still incur a charge |

For a discussion, send earlier visible user/assistant turns in `messages` with
the new question. Each discussion relies on caller-supplied history.

```json
{
  "model": "MODEL_ID_FROM_LIST_CLAUDE_MODELS",
  "messages": [{
    "role": "user",
    "content": "Independently review this stackable organizer design description. Check divider spacing, print tolerances, recessed hinges, and handling. State what you cannot verify."
  }],
  "max_output_tokens": 4000
}
```

The output budget is the caller's choice. Without it the provider adapter uses
the model's published maximum, or asks for a budget if none is published. It does
not silently substitute a model or impose an additional output cap. Only visible
answer text is returned; hidden thinking and signatures are not exposed.

### Long requests and retries

[Execution receipts](docs/M9-RELIABILITY.md) report elapsed time, stages and
whether Claude inference was attempted. Each call makes at most one inference
attempt. For `outcome_unknown` or a lost reply, report possible charges and
avoid an automatic retry. An explicit new call can be billed separately.

The Production connection reports the active deadline under `relay.execution`.
The current relay budget is 295 seconds, leaving five seconds for cleanup
within the project's 300-second function duration. Clients may stop sooner.
Closing a foreground request signals cancellation. To retrieve work later,
explicitly request a [background job](docs/M21-INFRASTRUCTURE.md).
Generate and save a fresh UUID v4 before calling `start_relay_job`. Pass the
chosen tool's arguments as JSON and native files separately. Use `get_relay_job`
with the same ID after a disconnect. A completed result is available for
seven days unless access is revoked or the key is changed. Cancelling
requires `cancel_relay_job`. Never use a new job ID to recover a lost reply.

### Context and cost

Send reference text in `context`. Use `estimate_claude_request` to count the
prepared prompt and estimate costs before generating. Caching is off by
default. For repeated long inputs, `cache` can request a five-minute (`5m`)
or one-hour (`1h`) Anthropic cache. Re-send the same inputs each time.
Check `cache.result` and `usage` for actual cache activity. The `cost` field
estimates USD from the reported tokens at published list rates.
See [M5 examples and limitations](docs/M5-CONTEXT.md).

### Independent review

Use `mode: "independent_review"` for a fresh assessment. Supply a list of
`requirements`, one neutral user question and any relevant files. Leave out
prior opinions, message history and `system`. For follow-ups, use the default
`discussion` mode with the history you want Claude to see.

Check `review.status` first. Only `valid` includes a report. Check its reasoning
against the supplied evidence yourself. An `incomplete` or `malformed` response
keeps the visible answer and explains the failure. See the
[M4 request example and report format](docs/M4-REVIEWS.md).

### Missing evidence

When Claude needs more evidence, a valid independent review can include
`review.report.evidence_requests`. Each request says what would help, why
it matters and which unverified requirements it concerns. Follow
`review.evidence_handling` to approve, fulfill or decline each request within
the original permissions. The relay never fetches evidence or initiates a
second call on its own. See the [M6 example](docs/M6-EVIDENCE.md).

### Revision review

Use `mode: "revision_review"` with `revision` and the two versions' files.
Keep prior finding IDs stable and include independent test results when
available. Review each previous issue as resolved, open, disputed or
unverified. New findings are listed separately. The relay checks file
assignments, optional SHA-256 pins, test references and verdict consistency.
The caller keeps the history and decides how to settle disagreements.
See the [comparison example](docs/M7-REVISIONS.md).

### Carry findings into the next review

Keep the [JSON handoff](docs/M13-HANDOFF.md) from a valid review alongside
the files you reviewed. The relay links issues to requirements by stable IDs
and records which bytes supplied the evidence. For the next comparison, pass
`JSON.stringify(review.handoff)` in `revision.handoff_json` and set
`revision.prior_findings` to `[]`. You can reorder requirements and rename
files. A change to the base file contents stops the call before inference.
Omit the entire `revision` object for a fresh independent review.

### Files

M3 accepts multiple UTF-8 source/text files and PNG, JPEG, GIF or WebP images.
Binary STL inputs receive a deterministic triangle-count/bounds summary for
Claude; this is explicitly marked as a summary, not full mesh interpretation.
Each receipt reports the filename, byte count, SHA-256 and interpretation used.
Re-send files needed for follow-up turns; the relay retains no attachment cache.

Set `output_file: { "file_name": "review.md", "mime_type": "text/markdown" }`
only when a file is wanted. For example, ask ChatGPT to “Have Claude write a short
Markdown review and give me a downloadable review.md.” Ask for raw file contents
when requesting source code.

With M3.1, ChatGPT receives instructions to verify the complete embedded file's
UTF-8 byte count and SHA-256, save a new private copy in Library, and link it in
the same reply. This requires host access to file and Library tools. The relay
cannot confirm a save or host a download. If the answer is incomplete or the
host cannot verify or save it, ChatGPT should explain the issue and omit the
link. See [file delivery](docs/M3-ATTACHMENTS.md#chatgpt-downloads-m31).

## Inspect an existing model

Use [`inspect_cad`](docs/M11-INSPECTION.md) to measure a binary STL and see
inside it without calling Claude. Pin the input with `expected_sha256` when
known. The default includes a three-view PNG. To add a horizontal cut at
Z = 1 in the file's coordinates, supply `sections: [{ "axis": "z", "position": 1 }]`.
Omit `units` when unknown. Physical dimensions then remain unverified.

Select `format: "openscad"` only with explicit permission to compile a
self-contained .scad file in isolation. Inspection never forwards the model
to Claude. A separate, explicitly requested `ask_claude` review can use
selected images and measurements.

## Requested CAD generation

For an explicit create or revise request, use [`generate_cad`](docs/M8-CAD.md).
It makes one billed request, renders the new self-contained OpenSCAD source
in isolation and validates the mesh before delivery. Set `exports` to `[]` to
skip the STL or `["stl"]` to include it. For revisions, select
the original .scad attachment, pin its hash when known and use a new output name.
A review alone never rebuilds or replaces a model.

For a [PNG preview](docs/M10-PREVIEWS.md), add `preview: "required"` to
either request. The relay draws top, front and isometric views of the exact
validated mesh without another Claude call. Use `"best_effort"` if the CAD
files are still useful when the image cannot be delivered. Omit `preview`
to skip the image. Check that the calling client exposes the requested option
before starting a paid generation.

Read `relay.cad` in connection status for the deployed worker check. The
[CAD guide](docs/M8-CAD.md) covers the example request, local resource limits,
validation scope and verification of downloads. STEP remains future work.

## Check a bore

Add [`bore`](docs/M12-BORE.md) to `generate_cad` or `inspect_cad` to test one straight,
Z-aligned hole in the validated mesh. Supply its XY center, nominal diameter,
through or blind condition, tolerances and, for a blind hole, depth from
the top. To check whether a round pin can fit geometrically, also specify
`min_clear_diameter`. A faceted hole can be narrower than its nominal diameter.

Read `bore.result` separately from tool status. Each criterion reports its
measurement, method, verdict and mesh digest. Unknown units or unsupported
geometry yield `unverified`. Checking the bore adds no Claude call.
Check other features, physical fit and printability independently.

## Verify a targeted revision

To fix an offset bore while keeping its diameter and the part's outer
dimensions, use [`targeted_revision`](docs/M14-TARGETED.md) in an explicit
`generate_cad` revision. Pin the original SCAD by SHA-256, select finding
IDs from the review handoff and specify which dimensions to protect.
This authorizes the isolated worker to render the original before inference.

Read `comparison` to see how each check changed. A centered bore can still
shrink from 6 mm to 5 mm. The report shows both the improvement in position
and the regression in diameter. Keep the original and decide whether to adopt
the candidate. An independent review requires a separate request.

## Check clearance between two parts

Use [`check_cad_clearance`](docs/M15-CLEARANCE.md) to see where a lid and
body meet at specific hinge angles. Supply two binary STLs in millimeters,
name the shared frame and place both parts explicitly at each pose. Set
`required_gap_mm` to check a design margin. Missing alignment leaves the
pose unverified. The relay checks the meshes without calling Claude.

Read each pose's result and witness coordinates. A clear pose says nothing
about angles between samples or the fit of a physical print.

## Check a hinge or slide throughout its travel

Use [`check_cad_motion`](docs/M16-MOTION.md) with the starting placement
of each part and the moving part's signed angle or displacement. The relay
checks the full interval, including positions between clear endpoints. A
pass gives a conservative lower bound on the gap. For a failure, compare
`verified_until` with `violation.t` to locate the transition. Both are
fractions of the requested travel. Unresolved contact stays unverified
when no positive margin was requested. This rigid check cannot predict
how a spring catch will flex.

## Check an assembly and its stops

Use [`check_cad_assembly`](docs/M17-ASSEMBLY.md) to check all pairs
of aligned binary STLs in one request. Supply a static assembly or move
one part through a rotation or straight slide. For example, a bolt can
touch a stop at the end of its travel while maintaining 1 mm of clearance
from a guide. The checker still examines the guide against the stop.

Set `allow_touch` only for a specified pair and time. A supporting plane
can prove that the parts cannot penetrate each other. Overlap still
fails when demonstrated, and ambiguous contact remains unverified.
An assembly passes only if every pair passes.

## Check a print profile

Use [`check_cad_print`](docs/M18-PRINT.md) with the usable build volume
and surface tolerance for your printer and material. You can also specify
a minimum bed contact area, a maximum overhang angle, minimum wall thickness
at selected lines, and minimum clearance between parts. Each STL uses its
original print orientation. Placement and motion apply only to the assembly.

For example, a 0.20 mm gap leaves 0.10 mm if each opposing surface can
move inward by 0.05 mm. That fails a 0.15 mm residual clearance requirement.
Check the reported measurements and unknowns before changing the design.
A pass covers only the supplied limits and probes. The tool does not run
a slicer, infer printer settings or predict a successful physical print.

## See where parts interfere

Use [`visualize_cad_assembly`](docs/M19-VISUALIZATION.md) with the same
aligned binary STLs and poses as the assembly check. The report highlights
a measured pair and shows its coordinates, gap and required clearance.
Set `animation` to true for a looping GIF of a slide or hinge rotation.
The GIF includes the measured pose even when it falls between frames.
Use the numeric results for continuous coverage and unresolved contacts.

## Correct a measured defect

With permission to render the original and request one billed revision,
use [`generate_cad` with `correction`](docs/M20-CORRECTION.md). Pin one
editable SCAD source and any read-only companion STLs by SHA-256. Choose
the failed checks to fix. For example, thicken a wall while keeping enough
clearance for a slide over its full travel.

The relay remeasures the original before calling Claude. It stops without
inference if the selected failures do not match, any other check fails or
evidence is missing. It then tests the candidate against the same bounds,
bore, print limits and assembly checks you supplied. Only a passing candidate
can return files. Review the before and after measurements and keep the
original until you decide whether to adopt the change.

## Stored state and key lifecycle

The database contains opaque connection IDs, encrypted key envelopes, safe
credential status, timestamps, latest sanitized provider error category, public OAuth client metadata, and hashed
codes/tokens/browser-session capabilities. Only explicit jobs store encrypted
request and result content. The job ID remains reserved after expiry to
prevent replay until the grant or connection is revoked.
Encryption uses the existing versioned AES-256-GCM key ring, with connection and
credential revision bound to the authenticated ciphertext.

Replacement validates before overwriting the current key. Failed validation
preserves it. Explicit connection deletion clears secret fields and revokes its
grants together; it cannot cancel a provider request already in progress or
revoke the key at Anthropic. The old M1 account/password tables remain inactive
and untouched; M2 neither reads them nor creates new account records.

Successful provider use updates validation and usage timestamps. After 24 hours
without successful validation, the next provider operation first checks Models
metadata. Operators can configure that cadence. A definite provider 401 marks
that key revision as needing attention; rate limits, billing errors, permission
errors, and outages are distinct. [Maintenance](docs/M21-INFRASTRUCTURE.md#maintenance-policy)
reports inactivity after 30 days by default. It leaves credentials and
sessions intact. Job expiry runs separately, including in report mode.
Read `relay.lifecycle` in connection status for the policy and last run.

## Configuration and local development

Use Node.js 24 and PostgreSQL. Infrastructure values belong in a local gitignored
`.env` or the hosting platform's sensitive environment settings. User Anthropic
keys belong only in the browser connection form, never environment variables,
chat, tool arguments, OAuth client-secret fields, or source control.

| Setting | Format | Required |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL URI; remote connections use verified TLS | Yes for relay |
| `CLAUDE_PUBLIC_ORIGIN` | HTTPS origin with no path, query, or fragment; loopback HTTP allowed locally | Yes, or legacy `BETTER_AUTH_URL` alias |
| `CREDENTIAL_ENCRYPTION_KEYS` | JSON object mapping key IDs to standard base64 encodings of exactly 32 bytes | Yes |
| `CREDENTIAL_ENCRYPTION_KEY_ID` | An exact key ID present in that map | Yes |
| `CLAUDE_KEY_REVALIDATION_HOURS` | Nonnegative number. Default `24`, `0` validates on every use | Optional |
| `CRON_SECRET` | Dedicated random bearer secret of at least 24 characters for daily maintenance | Required for scheduled maintenance |
| `RELAY_CLEANUP_MODE` | `report` by default. `delete` permanently removes eligible connections and expired sessions | Optional |
| `RELAY_INACTIVITY_DAYS` | Positive whole days. Reports default to `30` | Required for deletion |

Existing preview settings continue to work: `BETTER_AUTH_URL` supplies the origin
if the new name is absent. `BETTER_AUTH_SECRET` is no longer required or used.
No new secret is needed to move the already-configured preview to M2.

The SDK’s process-local OAuth rate counters are disabled: they do not provide
reliable per-client limits behind a serverless proxy and can group unrelated
clients into one bucket. M2 adds no application request quota. Existing hosting
protections remain operator-managed; this change does not configure edge rules.

```bash
npm ci
cp .env.example .env
# Fill the documented infrastructure settings privately.
npm run db:migrate
npm run dev
```

`db:migrate` and `dev` load `.env`. The build compiles code, writes probe fixtures,
and runs additive relay migrations **only when relay configuration is supplied**.
This runs the production migration during an authorized deployment. Build
secrets therefore need database DDL permission. Do not point a test build at an
unintended database. Migrations never modify/delete legacy M1 tables.

For probe-only use, configure `PROBE_PUBLIC_MODE=true` or `PROBE_BEARER_TOKEN`, plus
`PROBE_PUBLIC_ORIGIN`. No database is needed. A localhost relay is not automatically
reachable by ChatGPT.

## Verification

```bash
npm run typecheck
npm test
npm run build
```

The full gate requires a **disposable** PostgreSQL database and Chromium:

```bash
# Set TEST_DATABASE_URL to the disposable database.
npx playwright install chromium
npm run check:all
```

Each database suite creates an isolated schema and removes it afterward.
`test:db` and the browser test refuse to run without `TEST_DATABASE_URL`; plain
`npm test` skips database suites when it is absent and is not sufficient for a
release. CI supplies PostgreSQL 18 and installs Chromium. An existing Chromium
binary can be selected with `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

Tests use synthetic keys and injected Anthropic HTTP responses. They spend no
Claude credits. The browser suite exercises actual top-level redirects, key-only
enrollment, failed replacement, deletion, and OAuth code exchange. Protocol tests
cover PKCE, replay, client/resource isolation, refresh rotation, and revocation.
The [M2.1 guide](docs/M2.1-DIAGNOSTICS.md) separates simulated clocks and provider responses from real client checks.
PRs do not deploy or require manual checks. After merging, verify the production
commit and build, then run the phase's small native checks using the existing connection.

## Documentation

- [M2 implementation plan](docs/M2-CONNECTION-RELAY.md)
- [M2 verification and native test steps](docs/M2-VERIFICATION.md)
- [M3 source/image attachments and file return](docs/M3-ATTACHMENTS.md)
- [M4 independent reviews](docs/M4-REVIEWS.md)
- [M5 context, caching and cost estimates](docs/M5-CONTEXT.md)
- [M6 requests for missing evidence](docs/M6-EVIDENCE.md)
- [M7 revision review and disagreement resolution](docs/M7-REVISIONS.md)
- [M8 requested OpenSCAD generation and validated exports](docs/M8-CAD.md)
- [M9 long requests and failure recovery](docs/M9-RELIABILITY.md)
- [M10 previews of generated CAD models](docs/M10-PREVIEWS.md)
- [M11 inspection and cross-sections of existing models](docs/M11-INSPECTION.md)
- [M12 dimensional checks for a Z-aligned bore](docs/M12-BORE.md)
- [M13 review handoffs and evidence across revisions](docs/M13-HANDOFF.md)
- [M14 targeted CAD revisions and regression checks](docs/M14-TARGETED.md)
- [M15 clearance between two parts at specified poses](docs/M15-CLEARANCE.md)
- [M16 continuous hinge and slide checks](docs/M16-MOTION.md)
- [M17 assembly clearance and intentional contact](docs/M17-ASSEMBLY.md)
- [M18 print profiles and assembly tolerances](docs/M18-PRINT.md)
- [M19 visual collision reports and animated assemblies](docs/M19-VISUALIZATION.md)
- [M20 measured corrections and regression checks](docs/M20-CORRECTION.md)
- [M21 connection maintenance and resumable jobs](docs/M21-INFRASTRUCTURE.md)
- [Implementation and roadmap](docs/IMPLEMENTATION.md)
- [M0 file-transfer plan](docs/M0-FILE-TRANSFER.md) and [measured compatibility](docs/COMPATIBILITY.md)
- Historical [M1 setup](docs/M1-USER-KEYS.md) and [account design](docs/AUTH-AND-USER-KEYS.md)

## References

- [OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth)
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- [Anthropic API keys](https://platform.claude.com/docs/en/manage-claude/api-keys)
- [Claude Messages API](https://platform.claude.com/docs/en/api/messages/create)
- [Vercel function limits](https://vercel.com/docs/functions/limitations)
