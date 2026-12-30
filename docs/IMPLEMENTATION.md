# Implementation and roadmap

The accountless [M2 relay](M2-CONNECTION-RELAY.md) replaced password-based accounts.
[M2.1](M2.1-DIAGNOSTICS.md) makes connection lifetimes and validation observable.
Keep conversations and project state with the caller.

## Release sequence

Ship each phase separately. PR gates are automated type checks, unit/integration/
browser tests with synthetic providers and disposable databases, and CI. Do not
deploy PRs or require manual preview acceptance. After an authorized merge,
verify the production deployment and run a small production smoke test before
implementing the next phase. `vercel.json` enables automatic deployments only
for `main`. Keep the unconfigured file
probe working throughout. Historical M0 and M1 reports are evidence, not setup
instructions.

| Phase | Scope | Acceptance example |
| --- | --- | --- |
| M2.1 | Connection diagnostics and live longevity and lifecycle checks | Observe refresh on the same grant and a separate stale-key check. Use disposable connections for mutation tests. |
| M3 | [Source/image attachments, multi-file input, basic file return](M3-ATTACHMENTS.md) | Verify filenames and bytes through the authenticated relay and confirm which inputs Claude interpreted. |
| M3.1 | [ChatGPT downloads](M3-ATTACHMENTS.md#chatgpt-downloads-m31) | Check the requested file against its receipt, save it in the host and link the saved copy. |
| M4 | [Discussion and structured independent reviews](M4-REVIEWS.md) | Run independent positive and blind negative controls. Reject or flag malformed or partial output. |
| M5 | [Caller-provided context, caching, cost estimates, model capabilities](M5-CONTEXT.md) | Compare cold and warm usage and estimates with actual receipts. Preserve explicit model and budget choices. |
| M6 | [Structured requests for missing evidence](M6-EVIDENCE.md) | ChatGPT can approve, fulfill or decline a request within the original task permissions. |
| M7 | [Revision review and disagreement resolution](M7-REVISIONS.md) | Track resolved, disputed and new findings against known versions and independent tests. |
| M8 | [Requested artifact generation and validation](M8-CAD.md) | Return editable source and validated exports without altering originals. |
| M9 | [Reliability for long jobs and operational hardening](M9-RELIABILITY.md) | Measure timeouts, propagate cancellation, and avoid repeat inference on transient failures. |
| M10 | [Optional PNG previews of generated models](M10-PREVIEWS.md) | Show a shifted bore in top view. Match the preview to the delivered STL by SHA-256 within one inference. |
| M11 | [Standalone CAD inspection and cross-sections](M11-INSPECTION.md) | Reopen a saved STL by digest and expose a blind pocket in an authorized SCAD model with zero inference attempts. |
| M12 | [Check a Z-aligned bore](M12-BORE.md) | Pass a centered bore, measure a 2 mm shift, detect a thin obstruction and leave ambiguous profiles unverified. |
| M13 | [Carry review evidence across revisions](M13-HANDOFF.md) | Keep finding links after a rename and a requirement reorder. Reject changed base bytes and distinguish disputed results from missing evidence. |
| M14 | [Verify a targeted CAD revision](M14-TARGETED.md) | Recenter a 6 mm bore while preserving a 20 mm envelope. Flag a reduction to 5 mm even when the position improves. |
| M15 | [Check clearance between two parts](M15-CLEARANCE.md) | Measure the gap at a clear hinge pose, locate a collision at another angle and leave a missing transform unverified. |
| M16 | [Verify continuous rigid motion](M16-MOTION.md) | Certify a clear hinge sweep, detect an obstruction between clear poses and retain uncertainty at ambiguous contact. |
| M17 | [Check an assembly and its stops](M17-ASSEMBLY.md) | Permit a stop at the end of a slide, detect a tight guide mid-travel and include the fixed pair. |
| M18 | [Check print profiles and assembly tolerances](M18-PRINT.md) | Catch an undersized wall, flag an overhang and show a nominally clear assembly losing its required gap. |
| M19 | [Visual collision reports and animated assemblies](M19-VISUALIZATION.md) | Show a mid-slide violation in a PNG and GIF, preserve all pair results and withhold images when alignment is missing. |
| M20 | [Correct measured CAD failures](M20-CORRECTION.md) | Fix a measured defect in one explicitly authorized revision. Withhold the candidate if any regression check fails or remains unverified. |
| M21 | [Connection maintenance and resumable jobs](M21-INFRASTRUCTURE.md) | Count inactive connections without deleting them. Retrieve a job across requests and prevent a second inference after interrupted delivery. |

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
| `src/claude/` | Model metadata, explicit text history, request-scoped attachments, review validation, caller-owned handoffs and visible response files |
| `src/cad/` | Restricted OpenSCAD worker, readiness checks, binary STL validation, bore measurements, dimensional comparisons, plane sections, PNG rendering and clearance checks |
| `src/jobs/` | Encrypted snapshots, worker leases, inference checkpoints and result retrieval |
| `src/lifecycle.ts`, `src/maintenance.ts` | Inactivity reports, optional deletion, job expiry and recovery |
| `src/runtime.ts` | Configuration aliases, database TLS, additive migrations, transactional key updates |
| `src/probe.ts`, `src/download.ts` | Independent existing M0 file-transfer probe |

`/claude/mcp` requires a connection OAuth token. `/mcp` retains its independent
probe configuration. Public probe mode cannot grant Claude access.

## Persistence boundary

Persist encrypted credentials, protocol state, activity timestamps and the
latest aggregate maintenance report. Foreground tools process prompts,
responses and files within the request. Callers supply their own context.
An explicitly requested [background job](M21-INFRASTRUCTURE.md) stores an
encrypted input snapshot and any checkpoint until the job reaches a terminal
state. Its encrypted result is available for seven days. Minimal job IDs
remain reserved against replay until grant or connection revocation.

M2 adds `relay_*` tables. Old M1 account data is left inactive and unchanged; it
must not be copied into new connection IDs because encryption is bound to its
original owner/revision. Any later legacy-data cleanup is a separate explicit
operation. Connection deletion clears its secret and revokes its grants; it does
not assume a ChatGPT disconnect callback exists.

## Current tool contract

| Tool | Inputs | Behavior |
| --- | --- | --- |
| `get_connection_status` | `{}` | Masked status, renewal and validation diagnostics, relay version, capabilities, and settings URL. No provider call |
| `list_claude_models` | `{}` | Available models, limits and capabilities through the connected key |
| `estimate_claude_request` | Same inputs as `ask_claude` except `output_file` | Count prepared input and estimate uncached, cold and warm costs without generation |
| `ask_claude` | `model`, `messages`, optional `context`, `cache`, `mode`, `revision`, `requirements`, `system`, `max_output_tokens`, `files`, `output_file` | One reply with visible text, usage, cache activity, estimated cost, attachment receipts, an optional validated review with evidence requests and JSON handoff, and a requested embedded UTF-8 file |
| `generate_cad` | `mode`, `model`, `description`, `requirements`, `output_name`, `exports`, optional `preview`, `files`, `source`, `expected_bounds_mm`, `bore`, `targeted_revision`, `correction`, `max_output_tokens` | Editable OpenSCAD source, optional binary STL and PNG preview, measured geometry, requested bore checks, optional revision comparison and file receipts |
| `inspect_cad` | One file in `files`, optional `format`, `expected_sha256`, `units`, `preview`, `sections`, `bore`, `output_name` | Geometry, hashes, optional bore checks, PNG views and cross-sections. No provider call |
| `check_cad_clearance` | Two binary STL `files`, named `parts`, `poses`, optional `units`, `frame`, `required_gap_mm` | Minimum gap or intersection at each supplied pose, locations in the shared frame and part hashes. No provider call |
| `check_cad_motion` | Two binary STL `files`, named `parts`, starting `transforms`, one `motion`, `units`, `frame`, optional `required_gap_mm` | Continuous clearance for a signed rotation or straight slide. Reports a conservative bound, a measured violation or incomplete coverage. No provider call |
| `check_cad_assembly` | Two or more STL `files`, named `parts`, `transforms`, `frame`, `units`, optional `motion`, `required_gap_mm` and `rules` | All pair results, including stationary pairs, explicit clearance overrides and scoped touch permissions. No provider call |
| `check_cad_print` | One or more STL `files`, named `parts`, `units`, printer and material `profile`, optional `wall_probes` and assembly inputs | Individual print checks and assembly gaps with tolerance allowances. No provider call |
| `visualize_cad_assembly` | Assembly inputs plus optional `focus`, `view`, `animation`, `surface_tolerance_mm` and `output_name` | All pair results, an annotated PNG and an optional animated GIF of the selected motion. No provider call |
| `start_relay_job` | Fresh UUID v4 `job_id`, `tool`, `arguments_json`, optional native `files` | Queue one authorized operation and retain an encrypted snapshot |
| `get_relay_job` | `job_id`, optional `include_result` | Poll or resume eligible work, retrieve saved results and files |
| `cancel_relay_job` | `job_id` | Cancel unfinished work. A dispatched inference can still incur a charge |

No API key, owner ID, connection selector, or durable session ID is accepted from
the model. Tool authorization selects the connection. Model IDs and optional
output budgets are explicit; no silent model substitution or added token cap.

## M3: file-informed independent review

M3 builds on the measured M0 transport without a durable artifact store.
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

[M8](M8-CAD.md) adds a separate, explicitly requested OpenSCAD create or
revise operation. It returns new editable source and only the requested
validated export. The worker uses transient memory with a fixed lifetime.
The service has no general command tool, project history, automatic repair
loop or second CAD engine.

[M10](M10-PREVIEWS.md) adds an optional three-view PNG rendered from the
same validated mesh. The image supports visual review. Feature dimensions
and internal clearances still require independent checks.

## Existing models

[M11](M11-INSPECTION.md) inspects a binary STL directly. In `inspect_cad`,
compiling a supplied SCAD file requires explicit permission and `format: "openscad"`. The caller
declares units and selects any axis-aligned cuts. Foreground inspection
keeps the file and results within the request. Sharing selected evidence with Claude
requires a separate authorized review.

## Feature measurements

[M12](M12-BORE.md) shares one optional bore check between generation and
inspection. It measures the validated mesh in memory and binds each result to
the mesh SHA-256. Tool success and dimensional acceptance are separate.
A failed or unverified criterion never triggers regeneration or another review.

[M14](M14-TARGETED.md) uses selected [M13 findings](M13-HANDOFF.md) for an
explicitly requested revision. The worker renders the pinned source before
inference and the candidate afterward. The relay compares both meshes against
the same targets. The caller retains the original and decides on adoption.

[M15](M15-CLEARANCE.md) compares two validated meshes in a caller-defined
frame. It reports a gap and witness coordinates for each measurable pose.
Missing alignment remains unverified. Discrete checks cannot certify motion
between poses or real-world fit.

[M16](M16-MOTION.md) uses the same part placements for a continuous
rotation or translation. It subdivides uncertain intervals until the
geometry supports a conclusion or the computation runs out of time
or numerical precision.

[M17](M17-ASSEMBLY.md) checks every pair in one rigid assembly. Pair
rules can change the clearance or permit touch at a specified time.
A supporting plane can establish nonpenetration even at a zero gap.
Missing evidence affects the relevant pairs. The report preserves
all demonstrated violations.

[M18](M18-PRINT.md) measures each part in its original print orientation.
The caller supplies limits for a printer and material. The assembly checker
then uses the same surface allowance for each side of an ordinary gap.
An allowed nominal stop can remain unverified under that allowance.

[M19](M19-VISUALIZATION.md) projects the assembly at a measured pose
and optionally renders a sampled GIF. Measurements, signed travel and
the certified interval remain available independently of the images.

[M20](M20-CORRECTION.md) adds an optional correction to `generate_cad`.
The relay measures a pinned original and sends Claude the failures and
guard conditions. One candidate must pass every declared check against
the same companion meshes and placements. Adoption stays with the user.

## Long-running requests and maintenance

[M9](M9-RELIABILITY.md) covers foreground deadlines, cancellation and
execution receipts. [M21](M21-INFRASTRUCTURE.md) adds optional resumable
jobs. Queued work can resume before dispatch. A worker with a saved Claude
reply can resume local processing. An uncertain dispatch without a reply
cannot be replayed automatically.

Daily maintenance reports connections idle for at least 30 days by default.
Deleting dormant credentials and sessions requires a separate operator
decision and explicit configuration. Job expiry and recovery remain active
in report mode.

## Acceptance order

1. Synthetic unit, PostgreSQL, full HTTP, and actual Chromium tests.
2. Hosted CI; preserve the production probe. No PR deployments or manual PR tests.
3. After authorized merge, verify production commit/tree and build/migration outcome.
4. Use the existing Production connection for a small status/model/text or file smoke
   appropriate to the change. No reconnect or key mutation for ordinary release checks.
5. For [M21](M21-INFRASTRUCTURE.md#release-checks), check the effective
   inactivity policy, protected maintenance endpoint and native job tools.
   Verify retrieval and duplicate protection without changing live credentials.

Do not report SDK/browser simulation as native ChatGPT success, or successful
Models metadata as proof of inference credits, CAD correctness, or artifact
transport through the native Claude tool.
